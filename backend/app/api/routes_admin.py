"""Settings/ops API: staging providers, IM adapters, system status and limits."""

from __future__ import annotations

import json
import os
import re
from datetime import timedelta
from typing import Literal

from fastapi import APIRouter, Depends, HTTPException, Request, Response
from fastapi.concurrency import run_in_threadpool
from pydantic import BaseModel, Field
from sqlalchemy import func, select, text
from sqlalchemy.orm import Session

from .. import agent_skills, clock, request_trace
from ..db import DB, control_session, session_scope
from ..messaging.base import AdapterNotImplemented, WebhookRejected
from ..messaging.ingest import bind_chat, connection_context
from ..models import ChatBinding, ImConnection, InboundEvent, StagedObject, User
from ..security.auth import Principal, require_admin, require_reader, require_space_manager, require_user
from ..services import backups as backup_svc
from ..services.attachments import effective_quota_bytes
from ..services.conversations import Invalid, NotFound, get_conversation, iso
from ..services.downloads import issue_download
from ..staging import service as stg
from ..staging.base import StagingError
from ..tenant import im_connection_tenant
from .common import adapters_of, file_download, settings_of, staging_of, store_of, stream_download

router = APIRouter()


# ------------------------------------------------------------------ system


@router.get("/healthz")
def healthz():
    return {"status": "ok"}


@router.api_route("/agent/skills", methods=["GET", "HEAD"], include_in_schema=False)
def skill_catalog(response: Response):
    response.headers["Cache-Control"] = "no-cache"
    return agent_skills.manifest()


@router.api_route("/agent/skills/{name}/SKILL.md", methods=["GET", "HEAD"], include_in_schema=False)
def skill_document(name: str):
    skill = agent_skills.CATALOG.get(name)
    if not skill:
        raise HTTPException(status_code=404, detail="not found")
    return Response(skill.body, media_type="text/plain", headers={
        "Cache-Control": "no-cache", "ETag": f'"{skill.digest}"', "X-Content-Type-Options": "nosniff",
        "X-Convault-Skill-Version": skill.version,
    })


@router.get("/agent/convault_workspace.py", include_in_schema=False)
def agent_helper():
    """The agent workspace helper (public code, no user data), pinned by the sha256 in the MCP instructions."""
    from ..mcp_server import AGENT_HELPER, helper_sha256

    return file_download(AGENT_HELPER, "convault_workspace.py", helper_sha256(), media_type="text/x-python")


# The optional executor runner kit (public code and unit files, no user data): agent/executor.
RUNNER_FILES = ("convault-executor-setup.sh", "convault-executor-run", "convault-executor@.service",
                "convault-executor@.timer", "convault-executors.slice", "executor-prompt.txt")


@router.get("/agent/executor/{name}", include_in_schema=False)
def runner_file(name: str):
    import hashlib

    from ..mcp_server import AGENT_HELPER

    if name not in RUNNER_FILES:
        raise HTTPException(status_code=404, detail="not found")
    path = AGENT_HELPER.parent / "executor" / name
    digest = hashlib.sha256(path.read_bytes()).hexdigest() if path.is_file() else None
    return file_download(path, name, digest, media_type="text/plain; charset=utf-8")


@router.get("/readyz")
def readyz(request: Request):
    try:
        with session_scope() as db:
            db.execute(text("SELECT 1"))
    except Exception as e:  # noqa: BLE001
        request_trace.fail("database_check", "database_unavailable", e)
        raise HTTPException(status_code=503, detail="database unavailable")
    try:
        store_of(request).check_ready()
    except OSError as e:
        request_trace.fail("storage_check", "storage_unavailable", e)
        raise HTTPException(status_code=503, detail="storage unavailable") from None
    return {"status": "ready"}


@router.get("/api/config")
def public_config(request: Request, p: Principal = Depends(require_reader), db: Session = DB):
    s = settings_of(request)
    quota = effective_quota_bytes(db, s)
    return {
        "max_upload_bytes": s.max_upload_bytes,  # per file (chunked uploads)
        "upload_chunk_bytes": s.upload_chunk_bytes,  # per request
        "upload_max_chunk_bytes": s.upload_max_chunk_bytes,
        "gcs_upload_enabled": p.kind == "user" and p.space_id is None and s.gcs_upload_allowed(p.user_id),
        "upload_session_ttl_hours": s.upload_session_ttl_seconds // 3600,
        "storage_quota_bytes": quota,
        "max_attachments_per_message": s.max_attachments_per_message,
        "max_message_chars": s.max_message_chars,
        "coordinated_attachments": True,
        "export_ttl_hours": s.export_ttl_hours,
        "public_base_url": s.public_base_url,
        "mcp_url": f"{s.public_base_url}/mcp",
        "agent_skills": agent_skills.manifest(),
        "staging_default_ttl_hours": s.staging_default_ttl_hours,
        "staging_max_ttl_hours": s.staging_max_ttl_hours,
        "outbound_messaging_enabled": s.outbound_messaging_enabled,
        "blob_backend": s.effective_blob_backend,
    }


@router.get("/api/ops/status")
def ops_status(request: Request, p: Principal = Depends(require_admin), db: Session = DB):
    from ..services.conversations import storage_breakdown

    s = settings_of(request)
    data = stg.ops_status(db, s, caller_user_id=p.user_id)
    sb = storage_breakdown(db)
    data["storage"] = {
        **sb,
        "quota_bytes": effective_quota_bytes(db, s),
        "blob_backend": s.effective_blob_backend,
        "minio_bucket": s.minio_bucket if s.effective_blob_backend == "minio" else None,
    }
    data["im"] = {
        "failed_events": db.scalar(select(func.count()).select_from(InboundEvent).where(InboundEvent.status == "failed")),
    }
    data["users"] = {
        "total": int(db.scalar(select(func.count()).select_from(User)) or 0),
        "active": int(
            db.scalar(select(func.count()).select_from(User).where(User.status == "active", User.disabled_at.is_(None))) or 0
        ),
        "disabled": int(db.scalar(select(func.count()).select_from(User).where(User.disabled_at.is_not(None))) or 0),
    }
    data["backup"] = backup_svc.status(db)
    return data


@router.get("/api/ops/backup")
def backup_status(_: Principal = Depends(require_admin), db: Session = DB):
    return backup_svc.status(db)


class BackupReminderIn(BaseModel):
    reminder_days: int


@router.put("/api/ops/backup")
def set_backup_reminder(body: BackupReminderIn, _: Principal = Depends(require_admin), db: Session = DB):
    backup_svc.set_reminder(db, body.reminder_days)
    return backup_svc.status(db)


@router.get("/api/ops/traces")
def ops_traces(
    token_id: str | None = None,
    conversation_id: str | None = None,
    work_item_id: str | None = None,
    tool_name: str | None = None,
    only_errors: bool = False,
    hide_noise: bool = True,
    limit: int = 80,
    _: Principal = Depends(require_user),
    db: Session = DB,
):
    """Global sanitized Tool Trace log across MCP calls, wake-up webhooks, and agent steps."""
    from ..services import traces as trace_svc

    return trace_svc.list_traces(
        db,
        token_id=token_id or None,
        conversation_id=conversation_id or None,
        work_item_id=work_item_id or None,
        tool_name=tool_name or None,
        only_errors=only_errors,
        hide_noise=hide_noise,
        limit=limit,
    )


@router.get("/api/ops/traces/export")
def export_ops_traces(
    format: Literal["csv", "jsonl"] = "csv",
    token_id: str | None = None,
    tool_name: str | None = None,
    only_errors: bool = False,
    hide_noise: bool = True,
    _: Principal = Depends(require_space_manager),
    db: Session = DB,
):
    from ..services import traces as trace_svc

    payload = trace_svc.export_traces(db, format=format, token_id=token_id or None, tool_name=tool_name or None,
                                      only_errors=only_errors, hide_noise=hide_noise)
    filename = f"convault-traces-{clock.now():%Y%m%dT%H%M%SZ}.{format}"
    return Response(payload, media_type="text/csv" if format == "csv" else "application/x-ndjson",
                    headers={"Content-Disposition": f'attachment; filename="{filename}"', "Cache-Control": "no-store"})


# ----------------------------------------------------------------- staging


@router.get("/api/staging/providers")
def staging_providers(request: Request, _: Principal = Depends(require_admin)):
    return {"items": staging_of(request).describe()}


@router.post("/api/staging/providers/{name}/test")
async def staging_test(name: str, request: Request, _: Principal = Depends(require_admin)):
    reg = staging_of(request)
    try:
        p = reg.get(name)
        result = await run_in_threadpool(p.test_access)
    except StagingError as e:
        return {"ok": False, "detail": str(e)}
    except Exception as e:  # noqa: BLE001
        return {"ok": False, "detail": f"{type(e).__name__}: {e}"}
    return result


class StageIn(BaseModel):
    export_id: str
    provider: str
    ttl_seconds: int = Field(ge=60)
    confirm_transfer: bool = False


@router.post("/api/staging", status_code=202)
def stage(body: StageIn, request: Request, _: Principal = Depends(require_admin), db: Session = DB):
    try:
        o = stg.stage_export(db, settings_of(request), staging_of(request), body.export_id, body.provider,
                             body.ttl_seconds, confirm_transfer=body.confirm_transfer)
    except StagingError as e:
        raise Invalid(str(e)) from e
    return stg.staged_dict(o, settings_of(request))


@router.get("/api/staging")
def list_staged(request: Request, export_id: str | None = None, include_deleted: bool = True,
                p: Principal = Depends(require_admin), db: Session = DB):
    q = (
        select(StagedObject)
        .where(StagedObject.space_id == p.space_id, (StagedObject.user_id == p.user_id) | StagedObject.user_id.is_(None))
        .order_by(StagedObject.created_at.desc())
        .limit(200)
    )
    if export_id:
        q = q.where(StagedObject.artifact_id == export_id)
    if not include_deleted:
        q = q.where(StagedObject.state != "deleted")
    return {"items": [stg.staged_dict(o, settings_of(request)) for o in db.scalars(q)]}


def _staged(db: Session, staged_id: str, user_id: int | None) -> StagedObject:
    from ..db import get_current_tenant
    ctx = get_current_tenant()
    o = db.get(StagedObject, staged_id)
    if o is None or ctx is None or o.space_id != ctx.space_id or (o.user_id is not None and o.user_id != user_id):
        raise NotFound("staged object not found")
    return o


@router.get("/api/staging/{staged_id}")
def get_staged(staged_id: str, request: Request, p: Principal = Depends(require_admin), db: Session = DB):
    return stg.staged_dict(_staged(db, staged_id, p.user_id), settings_of(request))


@router.post("/api/staging/{staged_id}/download")
def staged_download(staged_id: str, request: Request, p: Principal = Depends(require_admin), db: Session = DB):
    """Returns how to download the staged copy: a provider signed URL when supported, else an app-mediated URL."""
    o = _staged(db, staged_id, p.user_id)
    if o.state != "active" or o.expires_at <= clock.now():
        raise HTTPException(status_code=409, detail=f"staged copy is not available (state={o.state})")
    provider = staging_of(request).get(o.provider)
    s = settings_of(request)
    remaining = int((o.expires_at - clock.now()).total_seconds())
    ttl = max(30, min(s.download_url_ttl_seconds, remaining))
    if "signed_url" in provider.capabilities().download_methods:
        url = provider.signed_url(stg.ref_for(o), ttl, o.object_name)
        if url:
            return {"kind": "signed_url", "method": "GET", "url": url, "url_expires_at": iso(clock.now() + timedelta(seconds=ttl)),
                    "note": "Provider-signed URL; expiry of this URL does not delete the object."}
    d = issue_download(db, s, p, "staged", o.id, f"/api/staging/{o.id}/content", ttl_seconds=ttl)
    return {"kind": "proxy", **d}


@router.get("/api/staging/{staged_id}/content")
def staged_content(staged_id: str, request: Request, p: Principal = Depends(require_admin), db: Session = DB):
    o = _staged(db, staged_id, p.user_id)
    if o.state != "active" or o.expires_at <= clock.now():
        request_trace.fail("staged_download", "copy_unavailable")
        raise HTTPException(status_code=410, detail="staged copy is no longer available")
    prov = staging_of(request).get(o.provider)
    return stream_download(prov.open_stream(stg.ref_for(o)), o.object_name, o.size_bytes, o.sha256)


@router.delete("/api/staging/{staged_id}")
def revoke_staged(staged_id: str, request: Request, p: Principal = Depends(require_admin), db: Session = DB):
    _staged(db, staged_id, p.user_id)
    o = stg.request_delete(db, staged_id, "revoked")
    return stg.staged_dict(o, settings_of(request))


@router.post("/api/staging/reconcile")
async def staging_reconcile(request: Request, _: Principal = Depends(require_admin)):
    return await run_in_threadpool(stg.reconcile, settings_of(request), staging_of(request))


# ------------------------------------------------------------- IM adapters

_ENV_NAME_RE = re.compile(r"^[A-Za-z_][A-Za-z0-9_]{0,127}$")
_ALLOWED_IM_ENV_TOKEN_RE = re.compile(r"(?:^|_)(?:TELEGRAM|TG|FEISHU|LARK|FS|WHATSAPP|WA|IM|MOCK)(?:_|$)", re.I)
_BLOCKED_SYSTEM_ENV_PREFIXES = (
    "DATABASE_",
    "POSTGRES_",
    "APP_DB_",
    "INDEXER_DB_",
    "ADMIN_",
    "GOOGLE_",
    "STAGING_",
    "DESIGN_PREVIEW_",
    "CONVAULT_",
    "AWS_",
    "OSS_",
    "GDRIVE_",
)
_BLOCKED_SYSTEM_ENV_NAMES = frozenset({"PATH", "HOME", "HOSTNAME", "PUBLIC_BASE_URL", "DATA_DIR", "PYTHONPATH"})


def _validate_secret_env(secret_env: dict[str, str]) -> dict[str, str]:
    clean: dict[str, str] = {}
    for k, v in secret_env.items():
        ks = str(k).strip()
        vs = str(v).strip()
        if not ks or not vs:
            continue
        if not _ENV_NAME_RE.match(vs):
            raise Invalid(
                f"secret_env['{ks}'] must be an environment variable name (e.g. TELEGRAM_BOT_TOKEN), not a raw secret"
            )
        upper = vs.upper()
        if (
            upper in _BLOCKED_SYSTEM_ENV_NAMES
            or upper.startswith(_BLOCKED_SYSTEM_ENV_PREFIXES)
            or not _ALLOWED_IM_ENV_TOKEN_RE.search(upper)
        ):
            raise Invalid(
                f"secret_env['{ks}'] must reference a dedicated IM secret variable (e.g. TELEGRAM_BOT_TOKEN)"
            )
        clean[ks] = vs
    return clean


def _normalize_chat_ids(ids: list[str] | None) -> list[str]:
    if not ids:
        return []
    out: list[str] = []
    seen: set[str] = set()
    for raw in ids:
        s = str(raw).strip()
        if s and s not in seen:
            seen.add(s)
            out.append(s)
    if len(out) > 200:
        raise Invalid("allowed_chat_ids cannot exceed 200 entries")
    return out


def _normalize_mode(mode: str | None) -> str:
    m = (mode or "webhook").strip().lower()
    if m not in ("webhook", "polling"):
        raise Invalid("mode must be 'webhook' or 'polling'")
    return m


def _validate_api_base(raw: str | None) -> str | None:
    if raw is None or not str(raw).strip():
        return None
    from ..config import get_settings
    from ..messaging.telegram import normalize_api_base

    try:
        return normalize_api_base(raw, allow_private=get_settings().webhook_allow_private)
    except ValueError as e:
        raise Invalid(str(e)) from e


@router.get("/api/im/adapters")
def im_adapters(request: Request, _: Principal = Depends(require_admin)):
    return {"items": [a.describe() for a in adapters_of(request).values()],
            "outbound_messaging_enabled": settings_of(request).outbound_messaging_enabled}


def connection_dict(c: ImConnection, public_base_url: str | None = None) -> dict:
    cfg = c.config or {}
    secret_env = dict(cfg.get("secret_env") or {})
    base = public_base_url or "{PUBLIC_BASE_URL}"
    return {
        "id": c.id,
        "provider": c.provider,
        "external_account_id": c.external_account_id,
        "display_name": c.display_name,
        "enabled": c.enabled,
        "auto_create_conversations": c.auto_create_conversations,
        "target_user_id": c.target_user_id,
        "mode": cfg.get("mode", "webhook"),
        "allowed_chat_ids": list(cfg.get("allowed_chat_ids") or []),
        "api_base_url": cfg.get("api_base_url"),
        "secret_env": secret_env,
        "secrets_present": {k: bool(os.environ.get(v)) for k, v in secret_env.items()},
        "created_at": iso(c.created_at),
        "webhook_url": f"{base}/api/im/webhooks/{c.id}",
        "feishu_private": bool(cfg.get("private_box")),
        "private_notifications": bool(cfg.get("notify_enabled")),
        "notification_secret_present": bool(cfg.get("notify_box")),
        "private_inbox": cfg.get("cid") if cfg.get("private_box") else None,
    }


@router.get("/api/im/connections")
def im_connections(request: Request, p: Principal = Depends(require_admin), db: Session = DB):
    base = settings_of(request).public_base_url
    return {"items": [connection_dict(c, base) for c in db.scalars(select(ImConnection).order_by(ImConnection.created_at))
                      if not c.config.get('private_box') or c.target_user_id == p.user_id]}


class ConnectionIn(BaseModel):
    provider: str
    external_account_id: str = Field(min_length=1, max_length=200)
    display_name: str = Field(min_length=1, max_length=200)
    auto_create_conversations: bool = True
    secret_env: dict[str, str] = Field(default_factory=dict)
    mode: str = "webhook"
    allowed_chat_ids: list[str] = Field(default_factory=list)
    api_base_url: str | None = None


class ConnectionUpdateIn(BaseModel):
    display_name: str | None = Field(default=None, min_length=1, max_length=200)
    enabled: bool | None = None
    auto_create_conversations: bool | None = None
    secret_env: dict[str, str] | None = None
    mode: str | None = None
    allowed_chat_ids: list[str] | None = None
    api_base_url: str | None = None


class FeishuPrivateIn(BaseModel):
    app_id: str = Field(pattern=r"^cli_[a-zA-Z0-9]+$", max_length=80)
    encrypt_key: str = Field(min_length=16, max_length=128, repr=False)
    verification_token: str = Field(min_length=16, max_length=128, repr=False)


@router.post("/api/im/feishu", status_code=201)
def feishu_private(body: FeishuPrivateIn, request: Request, p: Principal = Depends(require_admin), db: Session = DB):
    from ..messaging.feishu_private import configure
    settings = settings_of(request)
    return connection_dict(configure(db, settings, p.user_id, **body.model_dump()), settings.public_base_url)


@router.post("/api/im/feishu/{iid}/pair")
@router.delete("/api/im/feishu/{iid}/pair")
def pair_feishu(iid: str, request: Request, response: Response, p: Principal = Depends(require_admin), db: Session = DB):
    from ..messaging.feishu_private import pairing
    response.headers["Cache-Control"] = "no-store"
    return pairing(db, p.user_id, iid, request.method == "DELETE")


@router.post("/api/im/connections", status_code=201)
def create_connection(body: ConnectionIn, request: Request, p: Principal = Depends(require_admin), db: Session = DB):
    adapter = adapters_of(request).get(body.provider)
    if adapter is None:
        raise Invalid("unknown provider")
    if adapter.implementation_status != "working":
        raise Invalid(f"{body.provider} adapter is {adapter.implementation_status} in this build; connections cannot be created")
    acct = body.external_account_id.strip()
    existing = db.scalar(select(ImConnection).where(
        ImConnection.provider == body.provider,
        ImConnection.external_account_id == acct,
    ))
    if existing is not None:
        raise Invalid(f"a {body.provider} connection for account '{acct}' already exists")
    cfg: dict = {
        "secret_env": _validate_secret_env(body.secret_env),
        "mode": _normalize_mode(body.mode),
        "allowed_chat_ids": _normalize_chat_ids(body.allowed_chat_ids),
    }
    api_base = _validate_api_base(body.api_base_url)
    if api_base:
        cfg["api_base_url"] = api_base
    c = ImConnection(
        provider=body.provider,
        external_account_id=acct,
        display_name=body.display_name.strip(),
        auto_create_conversations=body.auto_create_conversations,
        target_user_id=p.user_id,
        config=cfg,
    )
    db.add(c)
    db.flush()
    return connection_dict(c, settings_of(request).public_base_url)


@router.patch("/api/im/connections/{connection_id}")
def update_connection(connection_id: str, body: ConnectionUpdateIn, request: Request,
                      p: Principal = Depends(require_admin), db: Session = DB):
    conn = db.get(ImConnection, connection_id, with_for_update=True)
    if conn is None or (conn.target_user_id is not None and conn.target_user_id != p.user_id):
        raise NotFound("connection not found")
    if body.display_name is not None:
        conn.display_name = body.display_name.strip()
    if body.enabled is not None:
        conn.enabled = body.enabled
    if body.auto_create_conversations is not None:
        conn.auto_create_conversations = body.auto_create_conversations
    cfg = dict(conn.config or {})
    if body.secret_env is not None:
        cfg["secret_env"] = _validate_secret_env(body.secret_env)
    if body.mode is not None:
        cfg["mode"] = _normalize_mode(body.mode)
    if body.allowed_chat_ids is not None:
        cfg["allowed_chat_ids"] = _normalize_chat_ids(body.allowed_chat_ids)
    if body.api_base_url is not None:
        api_base = _validate_api_base(body.api_base_url)
        if api_base:
            cfg["api_base_url"] = api_base
        else:
            cfg.pop("api_base_url", None)
    conn.config = cfg
    db.flush()
    return connection_dict(conn, settings_of(request).public_base_url)


@router.delete("/api/im/connections/{connection_id}")
def delete_connection(connection_id: str, p: Principal = Depends(require_admin), db: Session = DB):
    conn = db.get(ImConnection, connection_id)
    if conn is None or (conn.target_user_id is not None and conn.target_user_id != p.user_id):
        raise NotFound("connection not found")
    db.delete(conn)
    db.flush()
    return {"deleted": True, "id": connection_id}


@router.post("/api/im/connections/{connection_id}/telegram/register-webhook")
def telegram_register_webhook(connection_id: str, request: Request,
                              p: Principal = Depends(require_admin), db: Session = DB):
    from ..messaging.telegram import TelegramAdapter

    conn = db.get(ImConnection, connection_id)
    if conn is None or (conn.target_user_id is not None and conn.target_user_id != p.user_id):
        raise NotFound("connection not found")
    if conn.provider != "telegram":
        raise Invalid("connection is not a Telegram connection")
    adapter = adapters_of(request).get("telegram")
    if not isinstance(adapter, TelegramAdapter):
        raise Invalid("Telegram adapter unavailable")
    ctx = connection_context(conn)
    webhook_url = f"{settings_of(request).public_base_url}/api/im/webhooks/{conn.id}"
    try:
        return adapter.register_webhook(ctx, webhook_url)
    except (ValueError, RuntimeError) as e:
        raise Invalid(str(e)) from e


@router.get("/api/im/connections/{connection_id}/telegram/status")
def telegram_connection_status(connection_id: str, request: Request,
                               p: Principal = Depends(require_admin), db: Session = DB):
    from ..messaging.telegram import TelegramAdapter

    conn = db.get(ImConnection, connection_id)
    if conn is None or (conn.target_user_id is not None and conn.target_user_id != p.user_id):
        raise NotFound("connection not found")
    if conn.provider != "telegram":
        raise Invalid("connection is not a Telegram connection")
    adapter = adapters_of(request).get("telegram")
    if not isinstance(adapter, TelegramAdapter):
        raise Invalid("Telegram adapter unavailable")
    try:
        return adapter.get_status(connection_context(conn))
    except (ValueError, RuntimeError) as e:
        raise Invalid(str(e)) from e


@router.delete("/api/im/connections/{connection_id}/bindings/{binding_id}")
def delete_binding(connection_id: str, binding_id: str, p: Principal = Depends(require_admin), db: Session = DB):
    conn = db.get(ImConnection, connection_id)
    if conn is None or (conn.target_user_id is not None and conn.target_user_id != p.user_id):
        raise NotFound("connection not found")
    b = db.get(ChatBinding, binding_id)
    if b is None or b.connection_id != connection_id:
        raise NotFound("binding not found")
    db.delete(b)
    db.flush()
    return {"deleted": True, "id": binding_id}


@router.post("/api/im/events/{event_id}/retry")
def retry_im_event(event_id: str, request: Request, p: Principal = Depends(require_admin), db: Session = DB):
    ev = db.get(InboundEvent, event_id)
    if ev is None:
        raise NotFound("event not found")
    conn = db.get(ImConnection, ev.connection_id)
    if conn is not None and conn.target_user_id is not None and conn.target_user_id != p.user_id:
        raise NotFound("event not found")
    try:
        return request.app.state.ingestion.retry_event(event_id)
    except ValueError as e:
        raise Invalid(str(e)) from e


@router.get("/api/im/connections/{connection_id}/bindings")
def list_bindings(connection_id: str, p: Principal = Depends(require_admin), db: Session = DB):
    target = im_connection_tenant(db, db.get(ImConnection, connection_id))
    if target is None or target.user_id != p.user_id:
        raise NotFound("connection not found")
    rows = db.scalars(select(ChatBinding).where(ChatBinding.connection_id == connection_id))
    return {"items": [{"id": b.id, "external_chat_id": b.external_chat_id, "external_chat_title": b.external_chat_title,
                       "conversation_id": b.conversation_id, "created_at": iso(b.created_at)} for b in rows]}


class BindingIn(BaseModel):
    external_chat_id: str
    conversation_id: str
    external_chat_title: str | None = None


@router.post("/api/im/connections/{connection_id}/bindings", status_code=201)
def create_binding(connection_id: str, body: BindingIn, p: Principal = Depends(require_admin), db: Session = DB):
    target = im_connection_tenant(db, db.get(ImConnection, connection_id))
    if target is None or target.user_id != p.user_id:
        raise NotFound("connection not found")
    get_conversation(db, body.conversation_id)
    try:
        b = bind_chat(db, connection_id, body.external_chat_id, body.conversation_id, body.external_chat_title)
    except ValueError as e:
        raise NotFound(str(e)) from e
    return {"id": b.id, "conversation_id": b.conversation_id, "external_chat_id": b.external_chat_id}


@router.get("/api/im/events")
def im_events(status: str | None = None, p: Principal = Depends(require_admin), db: Session = DB):
    with control_session() as cdb:
        my_conn_ids = [
            c.id
            for c in cdb.scalars(select(ImConnection))
            if (t := im_connection_tenant(cdb, c)) is not None and t.user_id == p.user_id
        ]
    if not my_conn_ids:
        return {"items": []}
    q = select(InboundEvent).where(InboundEvent.connection_id.in_(my_conn_ids)).order_by(InboundEvent.received_at.desc()).limit(100)
    if status:
        q = q.where(InboundEvent.status == status)
    return {"items": [{"id": e.id, "provider": e.provider, "connection_id": e.connection_id, "dedupe_key": e.dedupe_key,
                       "event_type": e.event_type, "status": e.status, "attempts": e.attempts, "last_error": e.last_error,
                       "message_id": e.message_id, "received_at": iso(e.received_at), "occurred_at": iso(e.occurred_at)}
                      for e in db.scalars(q)]}


@router.api_route("/api/im/webhooks/{connection_id}", methods=["GET", "POST"])
async def im_webhook(connection_id: str, request: Request):
    """Inbound provider webhook. Authenticated by the provider's signature scheme, not by session."""
    body = await request.body()
    adapters = adapters_of(request)

    def load():
        with control_session() as db:
            c = db.get(ImConnection, connection_id)
            return (connection_context(c), c.enabled) if c else (None, False)

    ctx, enabled = await run_in_threadpool(load)
    if ctx is None or not enabled:
        raise HTTPException(status_code=404, detail="unknown connection")
    if ctx.provider == "feishu" and ctx.config.get("private_box"):
        from ..messaging.feishu_private import receive
        if request.method != "POST":
            raise HTTPException(status_code=405)
        try:
            return await run_in_threadpool(receive, settings_of(request), ctx.id, request.headers, body)
        except (ValueError, KeyError, TypeError, AttributeError, RecursionError):
            raise HTTPException(status_code=400, detail="Invalid Feishu event") from None
    adapter = adapters.get(ctx.provider)
    if ctx.provider == "mock" and not settings_of(request).im_mock_enabled:
        raise HTTPException(status_code=404, detail="unknown connection")
    if adapter is None or adapter.implementation_status != "working":
        raise HTTPException(status_code=501, detail=f"{ctx.provider} adapter is not implemented in this build")
    headers = {k.lower(): v for k, v in request.headers.items()}
    challenge = adapter.challenge_response(ctx, request.method, dict(request.query_params), headers, body)
    if challenge is not None:
        status, ctype, payload = challenge
        return Response(payload, status_code=status, media_type=ctype)
    if request.method != "POST":
        raise HTTPException(status_code=405)
    if not adapter.verify_webhook(ctx, headers, body):
        raise HTTPException(status_code=401, detail="webhook signature verification failed")
    try:
        events = adapter.parse_webhook(ctx, headers, body)
    except (WebhookRejected, AdapterNotImplemented) as e:
        raise HTTPException(status_code=400, detail=str(e)) from e
    ingestion = request.app.state.ingestion
    results = [await run_in_threadpool(ingestion.ingest, ev) for ev in events]
    failed = [r for r in results if r["status"] == "failed"]
    # Non-2xx asks the provider to redeliver; dedupe makes redelivery safe.
    return Response(
        content=json.dumps({"results": results}),
        status_code=500 if failed else 200,
        media_type="application/json",
    )


class FeishuNotificationsIn(BaseModel):
    enabled: bool
    app_secret: str | None = Field(default=None, min_length=16, max_length=256, repr=False)


@router.put('/api/im/feishu/{iid}/notifications')
def feishu_notifications(iid: str, body: FeishuNotificationsIn, request: Request,
                         p: Principal = Depends(require_admin), db: Session = DB):
    from ..messaging.feishu_notify import configure
    configure(db, settings_of(request), p.user_id, iid, body.enabled, body.app_secret)
    return {'saved': True}
