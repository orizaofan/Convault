"""Opt-in personal iOS alerts. Jobs carry opaque IDs, never content or device credentials."""
from __future__ import annotations

import hashlib
import re
import threading
import time
import uuid

import httpx2
import jwt
from fastapi import HTTPException
from sqlalchemy import delete, or_, select

from .. import clock, jobs
from ..config import Settings
from ..db import get_current_tenant, session_scope
from ..models import Conversation, IOSPushDevice, User, WebSession, WorkItem
from ..services.webhooks import _decrypt_secret, _encrypt_secret

JOB_KIND = "ios_task_notice"
HOSTS = {"development": "api.sandbox.push.apple.com", "production": "api.push.apple.com"}
ALERTS = {
    "question": "有任务等你回答。",
    "completed": "任务有新结果，请查看。",
    "failed": "有任务执行失败，请查看。",
    "stalled": "有协作分工停止响应，请处理。",
    "question_expired": "有协作提问超时未答，请处理。",
}


def _login(db, p):
    if p.kind != "user" or p.space_id is not None or not p.session_id or not p.user_id:
        raise HTTPException(403, "personal login required")
    sid = db.scalar(select(WebSession.id).where(
        WebSession.id == p.session_id, WebSession.user_id == p.user_id,
        WebSession.revoked_at.is_(None), WebSession.expires_at > clock.now()
    ).with_for_update())
    if not sid:
        raise HTTPException(401, "login expired")
    return sid


def register(db, settings: Settings, p, token: str, binding: str, environment: str, topic: str):
    sid = _login(db, p)
    if not settings.apns_enabled:
        raise HTTPException(503, "APNs unavailable")
    if (topic != settings.apns_topic or environment != settings.apns_environment
            or not re.fullmatch(r"(?:[0-9a-f]{2}){16,256}", token)
            or not re.fullmatch(r"(?i)[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}", binding)):
        raise HTTPException(400, "invalid device registration")
    digest = hashlib.sha256(token.encode()).hexdigest()
    previous = db.scalar(select(IOSPushDevice).where(IOSPushDevice.session_id == sid))
    if previous and (previous.token_hash, previous.binding, previous.topic, previous.environment) == (
            digest, binding, topic, environment):
        return
    # A token may move to another account on the same phone. Never retarget old jobs.
    box = _encrypt_secret(settings, "ios:" + digest + binding, token)
    db.execute(delete(IOSPushDevice).where(or_(IOSPushDevice.session_id == sid, IOSPushDevice.token_hash == digest)))
    db.add(IOSPushDevice(session_id=sid, token_hash=digest, token_box=box, binding=binding,
                         environment=environment, topic=topic))
    db.flush()


def unregister(db, p):
    sid = _login(db, p)
    db.execute(delete(IOSPushDevice).where(IOSPushDevice.session_id == sid))


def _devices(settings, uid):
    return (select(IOSPushDevice).join(WebSession).join(User)
            .where(WebSession.user_id == uid, WebSession.revoked_at.is_(None), WebSession.expires_at > clock.now(),
                   User.status == "active", User.disabled_at.is_(None), IOSPushDevice.topic == settings.apns_topic,
                   IOSPushDevice.environment == settings.apns_environment))


def queue(db, settings: Settings, work, kind: str, event_id: str):
    ctx = get_current_tenant()
    if not ctx or ctx.is_space or not ctx.user_id or not settings.apns_enabled or kind not in ALERTS:
        return
    for device in db.scalars(_devices(settings, ctx.user_id)):
        jobs.enqueue(db, JOB_KIND, {"device": device.id, "work": work.id, "kind": kind, "event": event_id,
                                    "expires": int(clock.now().timestamp()) + 1800})


def _current(work, payload):
    from ..services.work import _parse_iso
    kind, event = payload["kind"], payload["event"]
    if kind == "question":
        waiting = work.waiting or {}
        deadline = _parse_iso(waiting.get("expires_at"))
        return (work.status == "waiting_for_user" and waiting.get("question_id") == event
                and deadline is not None and deadline > clock.now())
    if kind in ("stalled", "question_expired"):
        from ..services.stuck import current
        return current(work, kind, event)
    return work.status == kind and work.latest_result_message_id == event and work.result_seen_id != event


_lock = threading.Lock()
_cached = None


def _provider(settings):
    global _cached
    key = (settings.apns_team_id, settings.apns_key_id, settings.apns_key_file)
    with _lock:
        now = int(time.time())
        if _cached is None or _cached[0] != key or not 0 <= now - _cached[1] < 45 * 60:
            bearer = jwt.encode({"iss": settings.apns_team_id, "iat": now}, settings.apns_key_file.read_bytes(),
                                algorithm="ES256", headers={"kid": settings.apns_key_id})
            _cached = key, now, bearer
        return _cached[2]


def _send(transport, settings, token, binding, payload):
    """Avoid the normal HTTP client access log, whose URL would contain a device token."""
    host = HOSTS[settings.apns_environment]
    event = uuid.uuid5(uuid.NAMESPACE_URL, ":".join(payload[k] for k in ("device", "kind", "event")))
    headers = {"authorization": "bearer " + _provider(settings), "apns-topic": settings.apns_topic,
               "apns-push-type": "alert", "apns-id": str(event), "apns-collapse-id": event.hex,
               "apns-expiration": str(payload["expires"])}
    body = {"aps": {"alert": {"title": "Convault", "body": ALERTS[payload["kind"]]}, "thread-id": "cv.tasks"},
            "binding": binding, "screen": "tasks"}
    request = httpx2.Request("POST", f"https://{host}/3/device/{token}", json=body, headers=headers,
                             extensions={"timeout": dict.fromkeys(("read", "write", "connect", "pool"), 8.0)})
    response = transport.handle_request(request)
    try:
        response.read()
        if response.status_code == 200:
            return True
        if response.status_code == 410 or (response.status_code == 400 and response.json().get("reason") in
                                            ("BadDeviceToken", "DeviceTokenNotForTopic")):
            return False
        raise RuntimeError("APNs refused delivery")
    finally:
        response.close()


class Delivery:
    """One lazy HTTP/2 pool per sequential worker. No tenant or device state is cached."""

    def __init__(self, settings: Settings):
        self.settings = settings
        self._transport: httpx2.HTTPTransport | None = None

    def close(self):
        if self._transport is not None:
            transport, self._transport = self._transport, None
            transport.close()

    def deliver(self, payload):
        settings = self.settings
        ctx = get_current_tenant()
        if (not ctx or ctx.is_space or not ctx.user_id or not settings.apns_enabled
                or payload["kind"] not in ALERTS or payload["expires"] <= clock.now().timestamp()):
            return
        with session_scope() as db:
            device = db.scalar(_devices(settings, ctx.user_id).where(IOSPushDevice.id == payload["device"]))
            work = db.get(WorkItem, payload["work"])
            if not device or not work or not _current(work, payload):
                return
            room = db.get(Conversation, work.conversation_id)
            if not room or room.archived_at or room.deleted_at:
                return
            binding, digest, box = device.binding, device.token_hash, device.token_box
        # Never hold a database transaction across the network call. Worker failures
        # go into durable job logs, so strip all provider exceptions and request URLs.
        try:
            token = _decrypt_secret(settings, "ios:" + digest + binding, box)
            if not token or hashlib.sha256(token.encode()).hexdigest() != digest:
                raise ValueError("invalid registration")
            if self._transport is None:
                self._transport = httpx2.HTTPTransport(
                    http1=False, http2=True, trust_env=False,
                    limits=httpx2.Limits(max_connections=2, max_keepalive_connections=1, keepalive_expiry=60),
                )
            valid = _send(self._transport, settings, token, binding, payload)
        except Exception:
            raise RuntimeError("APNs delivery failed") from None
        if not valid:
            with session_scope() as db:
                db.execute(delete(IOSPushDevice).where(IOSPushDevice.id == payload["device"]))
