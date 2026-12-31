"""Request-local diagnostics. Only route templates, internal enums and bounded identifiers may enter logs."""

from __future__ import annotations

import json
import logging
import os
import re
import time
import uuid
from contextvars import ContextVar
from dataclasses import dataclass, field
from datetime import datetime, timezone

from starlette.datastructures import Headers, MutableHeaders
from starlette.types import ASGIApp, Message, Receive, Scope, Send

log = logging.getLogger(__name__)
_INSTANCE = uuid.uuid4().hex[:12]  # Distinguish replicas without disclosing hostnames.
_METHODS = frozenset({"GET", "POST", "HEAD", "PUT", "DELETE", "PATCH", "OPTIONS"})
_CODES = frozenset("""
    NoSuchKey NoSuchBucket NoSuchVersion NotFound AccessDenied InvalidAccessKeyId
    InvalidRange SlowDown RequestTimeout RequestTimeTooSkewed SignatureDoesNotMatch
    ServiceUnavailable InternalError ExpiredToken InvalidToken PermanentRedirect
""".split())
_ISSUES = frozenset("""
    missing checksum_mismatch reader_unavailable busy_retry_same_read unsupported_type
    invalid_selection no_content too_large timeout encrypted corrupt inline_read_failed
""".split())
_ERRORS = frozenset("""
    BlobMissing OSError FileNotFoundError PermissionError TimeoutError TimeoutExpired ConnectionError
    ClientError ConnectTimeoutError EndpointConnectionError ReadTimeoutError ConnectionClosedError
    SSLError NoCredentialsError OperationalError InterfaceError CloudUnavailable
""".split())


@dataclass
class _Trace:
    scope: Scope
    request_id: str = field(default_factory=lambda: uuid.uuid4().hex)
    start: float = field(default_factory=time.monotonic)
    attachment: str | None = None
    failure: dict = field(default_factory=dict)
    issues: list[dict] = field(default_factory=list)

    def emit(self, status: int, event: str, detail: dict) -> None:
        record = dict(event=event, request_id=self.request_id, status=status, route=route_template(),
                      utc=datetime.now(timezone.utc).isoformat(timespec="milliseconds"),
                      method=safe_method(self.scope["method"]), instance=_INSTANCE,
                      range="range" in Headers(scope=self.scope), pid=os.getpid(),
                      duration_ms=round((time.monotonic() - self.start) * 1000), **detail)
        store = getattr(getattr(self.scope.get("app"), "state", None), "store", None)
        if getattr(store, "kind", None) in ("local", "minio"):
            record["blob_backend"] = store.kind
        aid = record.pop("attachment", None) or self.attachment
        if isinstance(aid, str) and re.fullmatch(r"att_[0-9a-f]{32}", aid):
            record["attachment_suffix"] = aid[-12:]
        log.warning(json.dumps(record, separators=(",", ":")))


# AnyIO copies the context into workers. Mutate the per-request object, never shared globals.
_current: ContextVar[_Trace | None] = ContextVar("convault_http_trace", default=None)


def safe_method(method: str) -> str:
    return method if method in _METHODS else "OTHER"


def request_id() -> str:
    trace = _current.get()
    return trace.request_id if trace else "-"


def route_template() -> str:
    trace = _current.get()
    if trace is None:
        return "/[unmatched]"
    scope = trace.scope
    # The MCP endpoint is a Starlette Route, not a FastAPI APIRoute.
    if scope["path"].rstrip("/") == "/mcp":
        return "/mcp"
    return getattr(scope.get("route"), "path", "/[unmatched]")


def attachment(aid: str) -> None:
    if trace := _current.get():
        trace.attachment = aid


def fail(stage: str, reason: str, exc: Exception | None = None) -> None:
    """Call with static labels only. Keep the innermost operation when errors are translated."""
    trace = _current.get()
    if not trace or trace.failure:
        return
    info = dict(stage=stage, reason=reason)
    if exc is not None:
        # Botocore makes per-service subclasses. Only use a known class from their MRO.
        info["error_type"] = next((cls.__name__ for cls in type(exc).__mro__ if cls.__name__ in _ERRORS), "other")
        if isinstance(exc, OSError) and isinstance(exc.errno, int):
            info["errno"] = exc.errno
    trace.failure = info


def s3_failure(operation: str, exc: Exception, status: int, code: str) -> None:
    if (trace := _current.get()) and not trace.failure:
        fail(operation, "storage_error", exc)
        if 100 <= status <= 599:
            trace.failure["storage_status"] = status
        if code in _CODES or re.fullmatch("[1-5][0-9]{2}", code):
            trace.failure["storage_code"] = code


def mcp_issue(tool: str, aid: str, issue: str) -> None:
    if trace := _current.get():
        if not isinstance(issue, str) or issue not in _ISSUES:
            issue = "other"
        trace.issues.append(dict(tool=tool, attachment=aid, issue=issue, **trace.failure))
        trace.failure = {}


def _fallback(status: int) -> dict:
    # These endpoints intentionally collapse several lifecycle states into one public response.
    route = route_template()
    if status == 410:
        if route.startswith(("/s/", "/p/")):
            return dict(stage="public_link", reason="link_unavailable")
        if "invite" in route or route in ("/api/invitations/accept", "/api/auth/register"):
            return dict(stage="invitation", reason="invite_unavailable")
        return dict(stage="http", reason="gone")
    if route == "/api/ios/device":
        return dict(stage="device_registration", reason="apns_unavailable")
    return dict(stage="http", reason="unavailable")


class RequestTrace:
    """Pure ASGI: no body reads or buffering, including SSE, uploads and Range downloads."""

    def __init__(self, app: ASGIApp):
        self.app = app

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return
        trace = _Trace(scope)
        token = _current.set(trace)
        status = 0

        async def traced_send(message: Message) -> None:
            nonlocal status
            if message["type"] == "http.response.start":
                status = message["status"]
                # Never trust or reflect an inbound ID. The proxy logs our response ID.
                MutableHeaders(scope=message)["X-Request-ID"] = trace.request_id
            await send(message)

        try:
            await self.app(scope, receive, traced_send)
        finally:
            try:
                if status in (410, 503):
                    trace.emit(status, "http_failure", trace.failure or _fallback(status))
                for issue in trace.issues:
                    trace.emit(status, "mcp_attachment_issue", issue)
            finally:
                _current.reset(token)
