"""Outbound wake-up webhooks for agent tokens (Grok Bot Standard Webhooks & generic hooks).

Security and design invariants:
  - Minimal event metadata only (event kind + IDs + short hint). NEVER sends message text,
    file contents, download URLs, or credentials. The awakened agent fetches what it is
    authorized to see through its own MCP token.
  - Webhook secrets are encrypted at rest with AES-256-GCM using a 32-byte key stored in
    `<data_dir>/.webhook.key` (mode 0600, shared by `app` and `worker` via the `/data` volume).
  - Strict SSRF checks on save AND on every delivery: HTTPS only (unless `webhook_allow_private`
    is explicitly set for tests), rejects userinfo, resolves DNS and blocks loopback / private /
    link-local / reserved IPs, and disables HTTP redirects so 302-to-metadata is impossible.
  - Native Standard Webhooks (`webhook-id`, `webhook-timestamp`, `webhook-signature: v1,<b64>`)
    for Grok Bot webhook routines, plus `bearer`, custom `header`, and `none`.
"""

from __future__ import annotations

import base64
import hashlib
import hmac
import http.client
import ipaddress
import json
import logging
import os
import re
import socket
import ssl
import tempfile
import time
import urllib.parse
import uuid
from datetime import datetime
from typing import Any

from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from sqlalchemy import select, text
from sqlalchemy.orm import Session

from .. import clock, jobs
from ..config import Settings
from . import manual_actions
from ..db import session_scope
from ..models import ApiToken, Conversation, Job, WorkItem
from .conversations import Invalid, NotFound, iso

log = logging.getLogger(__name__)

JOB_KIND = "wake_agent"
MAX_HISTORY = 10
COALESCE_COOLDOWN_SECONDS = 4
AUTH_MODES = ("standard_webhooks", "bearer", "header", "none")
EVENTS = ("work_assigned", "work_answered", "steward_requested", "attention")
DEFAULT_EVENTS = list(EVENTS)
HEADER_NAME_RE = re.compile(r"^[A-Za-z][A-Za-z0-9-]{0,63}$")
FORBIDDEN_HEADERS = frozenset({
    "host", "content-type", "content-length", "transfer-encoding", "connection",
    "user-agent", "accept", "accept-encoding",
})

EVENT_HINTS = {
    "attention": "Relevant conversation or task changes are available. Call list_agent_inbox; reading a notification does not accept work.",
    "work_assigned": "New or reassigned work item in Convault. Call list_my_work via Convault MCP to inspect and claim it.",
    "work_answered": "User replied or continued your work item in Convault. Call list_my_work via Convault MCP to resume.",
    "steward_requested": "Convault Steward action requested (summary or maintenance pass). Call list_my_work via Convault MCP.",
    "manual": "Manual wake-up from Convault. Call list_my_work via Convault MCP to check assigned work and steward requests.",
    "test": "Test wake-up from Convault webhook settings. No action required.",
}


# ------------------------------------------------------------------ secret box (AES-256-GCM)


def _master_key(settings: Settings) -> bytes:
    """Persistent 32-byte key in `<data_dir>/.webhook.key` (created once atomically, mode 0600)."""
    settings.data_dir.mkdir(parents=True, exist_ok=True)
    path = settings.data_dir / ".webhook.key"
    try:
        raw = path.read_bytes()
    except FileNotFoundError:
        # App and worker can both be first. Publish only complete bytes and
        # never replace a key another process has already started using.
        with tempfile.NamedTemporaryFile(dir=path.parent, prefix=".webhook-key-") as tmp:
            raw = os.urandom(32)
            tmp.write(raw)
            tmp.flush()
            os.fsync(tmp.fileno())
            try:
                os.link(tmp.name, path)
            except FileExistsError:
                raw = path.read_bytes()
    if len(raw) != 32:
        raise RuntimeError("corrupt .webhook.key")
    return raw


def _encrypt_secret(settings: Settings, token_id: str, secret: str) -> str:
    nonce = os.urandom(12)
    ct = AESGCM(_master_key(settings)).encrypt(nonce, secret.encode("utf-8"), token_id.encode("utf-8"))
    return base64.b64encode(nonce + ct).decode("ascii")


def _decrypt_secret(settings: Settings, token_id: str, box: str | None) -> str | None:
    if not box:
        return None
    blob = base64.b64decode(box)
    return AESGCM(_master_key(settings)).decrypt(blob[:12], blob[12:], token_id.encode("utf-8")).decode("utf-8")


# ------------------------------------------------------------------ URL & SSRF validation


_NAT64_WELL_KNOWN = ipaddress.ip_network("64:ff9b::/96")
_NAT64_LOCAL = ipaddress.ip_network("64:ff9b:1::/48")


def _is_public_ip(addr: ipaddress.IPv4Address | ipaddress.IPv6Address) -> bool:
    if not addr.is_global:
        return False
    if (addr.is_private or addr.is_loopback or addr.is_link_local
            or addr.is_multicast or addr.is_reserved or addr.is_unspecified):
        return False
    if isinstance(addr, ipaddress.IPv6Address):
        if addr in _NAT64_LOCAL:
            return False
        if addr in _NAT64_WELL_KNOWN:
            embedded = ipaddress.IPv4Address(int(addr) & 0xFFFFFFFF)
            return _is_public_ip(embedded)
        if addr.ipv4_mapped is not None and not _is_public_ip(addr.ipv4_mapped):
            return False
        if addr.sixtofour is not None and not _is_public_ip(addr.sixtofour):
            return False
        if addr.teredo is not None:
            server, client = addr.teredo
            if not _is_public_ip(server) or not _is_public_ip(client):
                return False
    return True


def _resolve_and_validate(
    url: str, *, allow_private: bool = False,
) -> tuple[str, urllib.parse.ParseResult, str, int, list[tuple[int, str]]]:
    clean = (url or "").strip()
    if not clean or len(clean) > 2000:
        raise Invalid("Webhook 地址格式不正确（长度需在 1–2000 字符内）")
    parsed = urllib.parse.urlparse(clean)
    allowed_schemes = ("https", "http") if allow_private else ("https",)
    if parsed.scheme not in allowed_schemes:
        raise Invalid("Webhook 地址必须使用 https://")
    if parsed.username or parsed.password:
        raise Invalid("Webhook 地址不能包含用户名或密码")
    host = (parsed.hostname or "").strip().lower()
    if not host:
        raise Invalid("Webhook 地址缺少有效域名")
    try:
        port = parsed.port or (443 if parsed.scheme == "https" else 80)
    except ValueError:
        raise Invalid("Webhook 地址端口无效") from None
    if not 1 <= port <= 65535:
        raise Invalid("Webhook 地址端口无效")
    if not allow_private:
        if host in ("localhost", "localhost.localdomain") or host.endswith(".local") or host.endswith(".internal"):
            raise Invalid("不允许将 Webhook 指向本机或内网地址")
    targets = _resolve_host_ips(host, port, allow_private=allow_private)
    return clean, parsed, host, port, targets


def validate_webhook_url(url: str, *, allow_private: bool = False) -> str:
    clean, *_ = _resolve_and_validate(url, allow_private=allow_private)
    return clean


def _resolve_host_ips(host: str, port: int, *, allow_private: bool) -> list[tuple[int, str]]:
    try:
        ip = ipaddress.ip_address(host)
    except ValueError:
        ip = None
    if ip is not None:
        if not allow_private and not _is_public_ip(ip):
            raise Invalid("不允许将 Webhook 指向内网、环回或保留 IP 地址")
        fam = socket.AF_INET6 if ip.version == 6 else socket.AF_INET
        return [(fam, str(ip))]
    try:
        infos = socket.getaddrinfo(host, port, type=socket.SOCK_STREAM)
    except socket.gaierror as e:
        raise Invalid(f"无法解析 Webhook 域名：{host} ({e})") from e
    if not infos:
        raise Invalid(f"无法解析 Webhook 域名：{host}")
    out: list[tuple[int, str]] = []
    seen: set[tuple[int, str]] = set()
    for info in infos:
        fam = info[0]
        raw_ip = info[4][0]
        addr = ipaddress.ip_address(raw_ip.split("%", 1)[0])
        if not allow_private and not _is_public_ip(addr):
            raise Invalid("不允许将 Webhook 指向解析到内网或保留 IP 的域名")
        key = (fam, str(addr))
        if key not in seen:
            seen.add(key)
            out.append(key)
    return out


# ------------------------------------------------------------------ Standard Webhooks signing


def _standard_webhook_key(secret: str) -> bytes:
    """Standard Webhooks secrets use `whsec_<base64>`; fall back gracefully to raw UTF-8 bytes."""
    if secret.startswith("whsec_"):
        raw_b64 = secret[len("whsec_"):]
        pad = "=" * (-len(raw_b64) % 4)
        try:
            decoded = base64.b64decode(raw_b64 + pad, validate=True)
            if decoded:
                return decoded
        except Exception:  # noqa: BLE001
            pass
    return secret.encode("utf-8")


def build_headers(auth_mode: str, header_name: str | None, secret: str | None, raw_body: bytes, *,
                  msg_id: str, timestamp: int) -> dict[str, str]:
    headers: dict[str, str] = {
        "Content-Type": "application/json",
        "User-Agent": "Convault-Wake/1.0",
        "webhook-id": msg_id,
        "webhook-timestamp": str(timestamp),
    }
    if auth_mode == "standard_webhooks":
        if not secret:
            raise Invalid("Standard Webhooks 模式需要配置发送密钥（如 whsec_...）")
        key = _standard_webhook_key(secret)
        signed = f"{msg_id}.{timestamp}.".encode("utf-8") + raw_body
        sig = base64.b64encode(hmac.new(key, signed, hashlib.sha256).digest()).decode("ascii")
        headers["webhook-signature"] = f"v1,{sig}"
    elif auth_mode == "bearer":
        if not secret:
            raise Invalid("Bearer 模式需要配置发送密钥")
        headers["Authorization"] = f"Bearer {secret}"
    elif auth_mode == "header":
        if not secret or not header_name:
            raise Invalid("自定义 Header 模式需要配置请求头名称与密钥")
        headers[header_name] = secret
    return headers


def _connect_pinned(family: int, ip_str: str, port: int, timeout: int) -> socket.socket:
    sock = socket.socket(family, socket.SOCK_STREAM)
    sock.settimeout(timeout)
    try:
        sock.connect((ip_str, port))
        return sock
    except BaseException:
        sock.close()
        raise


class _PinnedHTTPConnection(http.client.HTTPConnection):
    def __init__(self, host: str, port: int, *, family: int, ip_str: str, timeout: int):
        super().__init__(host, port, timeout=timeout)
        self._family = family
        self._ip_str = ip_str

    def connect(self) -> None:
        self.sock = _connect_pinned(self._family, self._ip_str, self.port, self.timeout)


class _PinnedHTTPSConnection(http.client.HTTPSConnection):
    def __init__(self, host: str, port: int, *, family: int, ip_str: str, timeout: int):
        super().__init__(host, port, timeout=timeout, context=ssl.create_default_context())
        self._family = family
        self._ip_str = ip_str

    def connect(self) -> None:
        raw = _connect_pinned(self._family, self._ip_str, self.port, self.timeout)
        try:
            self.sock = self._context.wrap_socket(raw, server_hostname=self.host)
        except BaseException:
            raw.close()
            raise


def _send_http(url: str, headers: dict[str, str], raw_body: bytes, *, timeout: int, allow_private: bool) -> tuple[bool, int, str | None]:
    # Resolve, validate every IP, and connect directly to the pinned IP (prevents DNS rebinding
    # TOCTOU and ignores environment proxies and HTTP redirects).
    try:
        _, parsed, host, port, targets = _resolve_and_validate(url, allow_private=allow_private)
    except Invalid as e:
        return False, 0, str(e)[:400]
    path = parsed.path or "/"
    if parsed.query:
        path = f"{path}?{parsed.query}"
    conn_cls = _PinnedHTTPSConnection if parsed.scheme == "https" else _PinnedHTTPConnection
    last_err: Exception | None = None
    for family, ip_str in targets:
        conn = conn_cls(host, port, family=family, ip_str=ip_str, timeout=timeout)
        try:
            conn.request("POST", path, body=raw_body, headers=headers)
            resp = conn.getresponse()
            status = int(resp.status)
            body_preview = resp.read(1024)
            if 200 <= status < 300:
                return True, status, None
            if 300 <= status < 400:
                return False, status, f"HTTP {status}: Redirect blocked ({status})"
            snippet = body_preview[:240].decode("utf-8", "replace").strip()
            detail = f"HTTP {status}" + (f": {snippet}" if snippet else "")
            return False, status, detail[:400]
        except OSError as e:
            last_err = e
            continue
        except Exception as e:  # noqa: BLE001
            return False, 0, f"{type(e).__name__}: {e}"[:400]
        finally:
            conn.close()
    return False, 0, f"{type(last_err).__name__}: {last_err}"[:400] if last_err else "connection failed"


# ------------------------------------------------------------------ token configuration & view


def webhook_view(t: ApiToken) -> dict[str, Any]:
    configured = bool(t.webhook_url)
    return {
        "configured": configured,
        "url": t.webhook_url,
        "auth_mode": t.webhook_auth_mode or "standard_webhooks",
        "header_name": t.webhook_header_name,
        "has_secret": bool(t.webhook_secret_box),
        "events": list(t.webhook_events) if t.webhook_events is not None else list(DEFAULT_EVENTS),
        "last_at": iso(t.webhook_last_at),
        "last_status": t.webhook_last_status,
        "last_error": t.webhook_last_error,
        "history": list(t.webhook_history or [])[:MAX_HISTORY],
    }


def configure_webhook(
    db: Session,
    settings: Settings,
    token_id: str,
    *,
    url: str | None,
    auth_mode: str = "standard_webhooks",
    header_name: str | None = None,
    secret: str | None = None,
    events: list[str] | None = None,
) -> ApiToken:
    """Set, update, or clear (url=None/empty) a token's outbound wake-up webhook.
    `secret=None` preserves the existing encrypted secret; `secret=""` clears it."""
    t = db.scalar(select(ApiToken).where(ApiToken.id == token_id).with_for_update())
    if t is None:
        raise NotFound("token not found")
    if t.token_prefix == "org-agent":
        raise Invalid("请由持有者配置原连接的 Webhook / configure the owner's original connection")
    if t.revoked_at is not None:
        raise Invalid("已吊销的令牌不能配置 Webhook")
    clean_url = (url or "").strip()
    if not clean_url:
        t.webhook_url = None
        t.webhook_auth_mode = None
        t.webhook_header_name = None
        t.webhook_secret_box = None
        t.webhook_events = None
        t.webhook_last_at = None
        t.webhook_last_status = None
        t.webhook_last_error = None
        t.webhook_history = None
        db.flush()
        return t
    validated_url = validate_webhook_url(clean_url, allow_private=settings.webhook_allow_private)
    if auth_mode not in AUTH_MODES:
        raise Invalid(f"不支持的鉴权方式：{auth_mode}")
    clean_header: str | None = None
    if auth_mode == "header":
        clean_header = (header_name or "").strip()
        if not HEADER_NAME_RE.match(clean_header) or clean_header.lower() in FORBIDDEN_HEADERS:
            raise Invalid("自定义请求头名称无效（例如 X-Webhook-Secret）")
    if secret is not None:
        s = secret.strip()
        if "\r" in s or "\n" in s:
            raise Invalid("发送密钥不能包含换行符")
        t.webhook_secret_box = _encrypt_secret(settings, t.id, s) if s else None
    if auth_mode in ("standard_webhooks", "bearer", "header") and not t.webhook_secret_box:
        raise Invalid("当前鉴权模式需要填写发送密钥")
    if auth_mode == "none":
        t.webhook_secret_box = None
    ev_list = DEFAULT_EVENTS if events is None else [e for e in dict.fromkeys(events) if e in EVENTS]
    if (validated_url, auth_mode, clean_header) != (t.webhook_url, t.webhook_auth_mode, t.webhook_header_name):
        t.test_wake_until = None
    t.webhook_url = validated_url
    t.webhook_auth_mode = auth_mode
    t.webhook_header_name = clean_header
    t.webhook_events = ev_list
    db.flush()
    return t


# ------------------------------------------------------------------ enqueue & deliver


def _active(t: ApiToken | None) -> bool:
    if t is None or t.revoked_at is not None:
        return False
    now = clock.now()
    return t.expires_at is None or t.expires_at > now


def delivery_connection(db, token):
    """Resolve the owner's current connection without copying secrets into a project."""
    if not _active(token):
        return None
    if token.token_prefix != "org-agent":
        return token
    from types import SimpleNamespace
    from ..db import get_current_tenant, validate_tenant_schema
    from ..models import ProjectAgent, AgentCredential, User
    from ..security import token_permissions
    ctx = get_current_tenant()
    if ctx is None or ctx.space_id is None or not token_permissions(db, token):
        return None
    g = db.scalar(select(ProjectAgent).where(ProjectAgent.space_id == ctx.space_id,
                                            ProjectAgent.project_token_id == token.id))
    if g is None:
        return None
    cred = db.get(AgentCredential, g.agent_id)
    if cred is None:
        return None
    owner = db.get(User, cred.owner_user_id)
    if owner is None or owner.status != "active" or owner.disabled_at is not None:
        return None
    schema = validate_tenant_schema(owner.tenant_schema)
    row = db.execute(text(f"SELECT id,name,expires_at,revoked_at,webhook_url,webhook_events,webhook_auth_mode,"
                          f"webhook_secret_box,webhook_header_name FROM {schema}.api_tokens WHERE id=:id"),
                     {"id": cred.token_id}).mappings().first()
    if row is None or row["revoked_at"] is not None or (row["expires_at"] is not None and row["expires_at"] <= clock.now()):
        return None
    return SimpleNamespace(**row)


def _public_error(delegated: bool, ok: bool, status: int, err: str | None) -> str | None:
    if ok or not delegated or not err:
        return err
    return f"HTTP {status}" if status else "connection failed"


def has_connection(db, token):
    if token is None:
        return False
    connection = delivery_connection(db, token)
    return bool(connection and connection.webhook_url)


def can_wake(db, token, event: str) -> bool:
    """Whether `event` would reach a webhook its owner configured. Says nothing about the agent running."""
    connection = delivery_connection(db, token)
    if connection is None or not connection.webhook_url:
        return False
    return event in (connection.webhook_events if connection.webhook_events is not None else DEFAULT_EVENTS)


def enqueue_wake(
    db: Session,
    token_id: str | None,
    event: str,
    *,
    conversation_id: str | None = None,
    work_item_id: str | None = None,
    work_title: str | None = None,
    message_id: str | None = None,
    seq: int | None = None,
    force: bool = False,
) -> bool:
    """Enqueue an async wake-up webhook job inside the caller's DB transaction (best-effort)."""
    if not token_id:
        return False
    if work_item_id and event in {"work_assigned", "work_answered"}:
        from ..models import WorkItem
        from .work import owner_gate
        item = db.get(WorkItem, work_item_id)
        if item is not None and owner_gate(item):
            return False
    t = db.get(ApiToken, token_id)
    connection = delivery_connection(db, t)
    if connection is None or not connection.webhook_url:
        return False
    enabled = connection.webhook_events if connection.webhook_events is not None else DEFAULT_EVENTS
    if not force and event not in enabled:
        return False
    if not force and event == "work_assigned":
        from ..security.auth import token_principal_by_id
        from .agents import accepting
        tp = token_principal_by_id(db, t.id)
        if tp is not None and not accepting(db, tp):
            return False
    conv_title = None
    if conversation_id:
        c = db.get(Conversation, conversation_id)
        conv_title = c.title if c is not None else None
    payload = {
        "webhook_id": f"msg_{uuid.uuid4().hex}",
        "token_id": t.id,
        "event": event,
        "occurred_at": iso(clock.now()),
        "conversation_id": conversation_id,
        "conversation_title": conv_title,
        "work_item_id": work_item_id,
        "work_title": work_title,
        "message_id": message_id,
        "seq": seq,
    }
    # Anti-storm coalescing: if a wake job for this token is already queued, merge into it instead
    # of firing back-to-back duplicate webhooks for rapid clicks/reassignments.
    from ..db import get_current_tenant

    ctx = get_current_tenant()
    if ctx is not None and ctx.space_id is not None:
        payload["space_id"] = ctx.space_id
    q_existing = select(Job).where(Job.kind == JOB_KIND, Job.status == "queued", Job.payload["token_id"].astext == t.id)
    if ctx is not None:
        q_existing = q_existing.where(Job.user_id == ctx.user_id, Job.space_id == ctx.space_id)
    existing = db.scalar(q_existing.order_by(Job.id.desc()).with_for_update(skip_locked=True).limit(1))
    if existing is not None:
        merged = dict(existing.payload or {})
        evs = list(dict.fromkeys([*(merged.get("events") or ([merged["event"]] if merged.get("event") else [])), event]))
        merged.update({k: v for k, v in payload.items() if v is not None})
        merged["events"] = evs
        merged["coalesced_count"] = int(merged.get("coalesced_count") or 1) + 1
        existing.payload = merged
        db.flush()
        return True
    # Short cooldown if we just woke this token seconds ago for a non-test event (allows nearby bursts to coalesce).
    delay = 0
    last_ev = (t.webhook_history[0].get("event") if t.webhook_history else None)
    if not force and last_ev != "test" and t.webhook_last_at is not None and not t.webhook_last_error:
        elapsed = (clock.now() - t.webhook_last_at).total_seconds()
        if 0 <= elapsed < COALESCE_COOLDOWN_SECONDS:
            delay = COALESCE_COOLDOWN_SECONDS
    jobs.enqueue(db, JOB_KIND, payload, max_attempts=3, delay_seconds=delay)
    return True


def _prepare_delivery(
    settings: Settings, t: ApiToken, body_data: dict[str, Any], *, msg_id: str | None = None,
) -> tuple[str, dict[str, str], bytes]:
    mode = t.webhook_auth_mode or "standard_webhooks"
    secret = _decrypt_secret(settings, t.id, t.webhook_secret_box)
    raw_body = json.dumps(body_data, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    msg_id = msg_id or f"msg_{uuid.uuid4().hex}"
    ts = int(clock.now().timestamp())
    headers = build_headers(mode, t.webhook_header_name, secret, raw_body, msg_id=msg_id, timestamp=ts)
    return t.webhook_url, headers, raw_body


def _record_delivery(
    token_id: str,
    body_data: dict[str, Any],
    *,
    ok: bool,
    status: int,
    err: str | None,
    latency_ms: int,
) -> datetime:
    now = clock.now()
    with session_scope() as db:
        t = db.scalar(select(ApiToken).where(ApiToken.id == token_id).with_for_update())
        if t is None:
            return now
        t.webhook_last_at = now
        t.webhook_last_status = status
        t.webhook_last_error = err
        entry = {
            "at": iso(now),
            "event": body_data.get("event") or "manual",
            "ok": ok,
            "status": status,
            "error": err,
            "latency_ms": latency_ms,
        }
        if body_data.get("coalesced_count") and body_data["coalesced_count"] > 1:
            entry["coalesced_count"] = body_data["coalesced_count"]
        t.webhook_history = [entry, *list(t.webhook_history or [])][:MAX_HISTORY]
        from . import traces as trace_svc

        trace_svc.record_in_session(
            db,
            source="webhook",
            tool_name=f"webhook:{body_data.get('event') or 'manual'}",
            ok=ok,
            token_id=t.id,
            token_name=t.name,
            duration_ms=latency_ms,
            error_code=None if ok else (f"http_{status}" if status else "network"),
            error_message=err,
            conversation_id=body_data.get("conversation_id"),
            work_item_id=body_data.get("work_item_id"),
            message_id=body_data.get("message_id"),
            summary={
                "status": status,
                # A delayed retry can finish after a new assignment to the same executor.
                "occurred_at": body_data.get("occurred_at"),
                **({"coalesced_count": body_data["coalesced_count"]} if body_data.get("coalesced_count") else {}),
            },
            emit_sse=bool(body_data.get("work_item_id")),
        )
        db.flush()
    return now


def _build_body(settings: Settings, token_name: str, payload: dict[str, Any]) -> dict[str, Any]:
    ev = payload.get("event") or "manual"
    out: dict[str, Any] = {
        "source": "convault",
        "convault_url": settings.public_base_url,
        "event": ev,
        "agent": token_name,
        "occurred_at": payload.get("occurred_at") or iso(clock.now()),
        "hint": EVENT_HINTS.get(ev, EVENT_HINTS["manual"]),
    }
    for k in ("space_id", "conversation_id", "conversation_title", "work_item_id", "work_title", "message_id", "seq", "events", "coalesced_count"):
        if payload.get(k) is not None:
            out[k] = payload[k]
    if out.get("space_id") is not None:
        out["hint"] += " Use the provided space_id for space-scoped MCP calls. Accept only if your owner permits."
    return out


def deliver_wake_job(settings: Settings, payload: dict[str, Any]) -> None:
    """Worker handler for `wake_agent` jobs. Raises on transient failures so the job queue retries."""
    tid = payload.get("token_id")
    if not tid:
        return
    with session_scope() as db:
        t = db.get(ApiToken, tid)
        delegated = bool(t and t.token_prefix == "org-agent")
        connection = delivery_connection(db, t)
        if connection is None or not connection.webhook_url:
            return
        cid = payload.get("conversation_id")
        if cid:
            from ..security import token_reaches
            conversation = db.get(Conversation, cid)
            if conversation is None or conversation.deleted_at is not None or not token_reaches(db, t, cid):
                return
        body = _build_body(settings, t.name, payload)
        enabled = connection.webhook_events if connection.webhook_events is not None else DEFAULT_EVENTS
        if body["event"] not in enabled and body["event"] not in ("manual", "test"):
            return
        url, headers, raw_body = _prepare_delivery(settings, connection, body, msg_id=payload.get("webhook_id"))
    # Outbound network I/O happens completely outside any DB transaction or row lock.
    t0 = time.monotonic()
    ok, status, err = _send_http(url, headers, raw_body, timeout=settings.webhook_timeout_seconds,
                                 allow_private=settings.webhook_allow_private)
    safe_err = _public_error(delegated, ok, status, err)
    latency_ms = max(0, int((time.monotonic() - t0) * 1000))
    _record_delivery(tid, body, ok=ok, status=status, err=safe_err, latency_ms=latency_ms)
    if not ok:
        # 4xx client errors (except 408/429) won't succeed on retry — record status without noisy retries.
        if 400 <= status < 500 and status not in (408, 429):
            log.warning("wake webhook %s returned permanent %s: %s", tid, status, safe_err)
            return
        raise RuntimeError(f"wake webhook failed ({status}): {safe_err}")


def send_direct_wake(
    settings: Settings,
    token_id: str,
    *,
    event: str = "test",
    conversation_id: str | None = None,
    work_item_id: str | None = None,
    message_id: str | None = None,
) -> dict[str, Any]:
    """Synchronous wake-up (used by '测试唤醒' and manual '立即唤醒' buttons)."""
    from ..security import token_permissions
    with session_scope() as db:
        t = db.get(ApiToken, token_id, with_for_update=True)
        if t is None:
            raise NotFound("token not found")
        delegated = t.token_prefix == "org-agent"
        if event == "test" and delegated:
            raise Invalid("组织共享智能体的 Webhook 由持有者在原连接测试 / Test webhooks on the owner's original connection")
        if not _active(t) or not token_permissions(db, t):
            raise Invalid("令牌已吊销或过期")
        connection = delivery_connection(db, t)
        if connection is None or not connection.webhook_url:
            raise Invalid("该令牌尚未配置唤醒 Webhook")
        from ..security import token_reaches

        conv_title = None
        work_title = None
        if work_item_id:
            w = db.get(WorkItem, work_item_id)
            if w is not None:
                conversation_id = conversation_id or w.conversation_id
                c_for_w = db.get(Conversation, w.conversation_id)
                if c_for_w is not None and c_for_w.deleted_at is None and token_reaches(db, t, w.conversation_id):
                    work_title = w.title
                else:
                    work_item_id = None
                    conversation_id = None
        if conversation_id:
            c = db.get(Conversation, conversation_id)
            if c is not None and c.deleted_at is None and token_reaches(db, t, conversation_id):
                conv_title = c.title
            else:
                conversation_id = None
        from ..db import get_current_tenant
        body = _build_body(settings, t.name, {
            "space_id": get_current_tenant().space_id,
            "event": event,
            "occurred_at": iso(clock.now()),
            "conversation_id": conversation_id,
            "conversation_title": conv_title,
            "work_item_id": work_item_id,
            "work_title": work_title,
            "message_id": message_id,
        })
        url, headers, raw_body = _prepare_delivery(settings, connection, body)
        # All manual entry points share this tenant's token, including project participants.
        window = max(10, settings.webhook_timeout_seconds + 2)
        if event == "test":
            until = t.test_wake_until = manual_actions.reserve(t.test_wake_until, window)
        else:
            until = t.manual_wake_until = manual_actions.reserve(t.manual_wake_until, window)
    # Never hold ApiToken row locks or a DB connection across synchronous HTTP delivery.
    t0 = time.monotonic()
    ok, status, err = _send_http(url, headers, raw_body, timeout=settings.webhook_timeout_seconds,
                                 allow_private=settings.webhook_allow_private)
    safe_err = _public_error(delegated, ok, status, err)
    latency_ms = max(0, int((time.monotonic() - t0) * 1000))
    recorded_at = _record_delivery(token_id, body, ok=ok, status=status, err=safe_err, latency_ms=latency_ms)
    return {"ok": ok, "status": status, "error": safe_err, "at": iso(recorded_at),
            "retry_after": manual_actions.remaining(until)}
