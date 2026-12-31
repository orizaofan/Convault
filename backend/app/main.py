"""FastAPI application factory."""

from __future__ import annotations

import asyncio
import contextlib

import anyio
import gzip
import json
import logging
import re
from pathlib import Path

from fastapi import FastAPI, Request
from fastapi.responses import FileResponse, JSONResponse, RedirectResponse, Response
from starlette.concurrency import run_in_threadpool
from starlette.routing import Route

from . import logging_setup, request_trace
from .security.login_admission import LoginAdmission
from .api import routes_boards
from .api import routes_consultations
from .api import routes_admin, routes_clip, routes_core, routes_exports, routes_ingest, routes_invitations, routes_recorder, routes_schedules, routes_share, routes_spaces, routes_steward, routes_users, routes_work
from .api.design_preview import PREFIX as PREVIEW_PREFIX, design_preview, design_preview_root
from .api import routes_organizations
from .config import Settings, get_settings
from . import schema_guard
from .db import control_session, init_engine, space_activity, tenant_context
from .events import EventHub
from .mcp_server import build_mcp, mcp_asgi
from .messaging.ingest import IngestionService
from .messaging.registry import build_adapters
from .security import ensure_admin
from .security.auth import LoginThrottle
from .services.attachments import QuotaExceeded, TooLarge
from .security.permissions import PermissionDenied
from .services.uploads import CapabilityInvalid, OffsetConflict
from .services.conversations import EditConflict, Invalid, NotFound
from .services.requirements import RequirementConflict
from .services.work import QuestionConflict
from .services.exports import TooBusy
from .services.manual_actions import RecentAction
from .staging.registry import StagingRegistry, build_registry
from .storage.blobs import build_blob_store
from .tenant import resolve_asgi_tenant
from .ui_assets import read_asset

log = logging.getLogger(__name__)

# Only the fixed shell may be embedded by our own UI. The shell and its
# srcdoc child inherit these limits before any markup is parsed.
HTML_SANDBOX_CSP = (
    "sandbox allow-scripts; frame-ancestors 'self'; default-src 'none'; "
    "base-uri 'none'; form-action 'none'; object-src 'none'; worker-src 'none'; "
    "connect-src 'none'; frame-src about:; script-src 'unsafe-inline'; style-src 'unsafe-inline'; "
    "img-src data: blob:; media-src data: blob:; font-src data:"
)

SPA_CSP = (
    "default-src 'self'; img-src 'self' blob: data:; media-src 'self' blob:; style-src 'self' 'unsafe-inline'; "
    "script-src 'self'; worker-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; "
    "form-action 'self'; object-src 'none'"
)


# Streaming upload endpoints: they enforce their own size limit while writing to disk.
UPLOAD_PATH = re.compile(r"^(?:/design-preview)?(?:/api/conversations/[^/]+/uploads|/api/agent-uploads/[^/]+"
                         r"|/api/upload-sessions/[^/]+/chunks/[^/]+|/api/clip/conversations/[^/]+/upload"
                         r"|/api/conversations/[^/]+/ingest/files"
                         r"|/api/conversations/[^/]+/ingest/upload-sessions/[^/]+/chunks/[^/]+"
                         r"|/api/account/avatar)$")


class BodyLimit:
    """Buffers request bodies up to a small limit before any parsing or authentication.

    Without it, JSON endpoints (including the anonymous login) read arbitrarily large bodies
    into memory. Uploads stream to disk under their own limit and are exempt.
    """

    def __init__(self, app, settings: Settings):  # noqa: ANN001
        self.app = app
        self.settings = settings

    async def __call__(self, scope, receive, send):  # noqa: ANN001
        if scope["type"] != "http" or UPLOAD_PATH.match(scope["path"]):
            return await self.app(scope, receive, send)
        limit = (self.settings.max_webhook_body_bytes if scope["path"].startswith("/api/im/webhooks/")
                 else self.settings.max_request_body_bytes)
        if scope["path"].startswith("/p/"):
            limit = min(32768, limit)
        for k, v in scope.get("headers", []):
            if k == b"content-length" and v.isdigit() and int(v) > limit:
                return await _too_large(send, limit)
        chunks, size = [], 0
        while True:
            msg = await receive()
            if msg["type"] == "http.disconnect":
                return
            chunk = msg.get("body", b"")
            size += len(chunk)
            if size > limit:
                return await _too_large(send, limit)
            chunks.append(chunk)
            if not msg.get("more_body"):
                break
        body = b"".join(chunks)
        sent = False

        async def replay():
            nonlocal sent
            if not sent:
                sent = True
                return {"type": "http.request", "body": body, "more_body": False}
            return await receive()

        return await self.app(scope, replay, send)


async def _too_large(send, limit: int) -> None:  # noqa: ANN001
    body = json.dumps({"detail": f"request body exceeds {limit} bytes"}).encode()
    await send({"type": "http.response.start", "status": 413,
                "headers": [(b"content-type", b"application/json"), (b"content-length", str(len(body)).encode())]})
    await send({"type": "http.response.body", "body": body})


class _Delegate:
    """Stable ASGI endpoint forwarding to the current MCP transport app."""

    inner = None

    async def __call__(self, scope, receive, send):  # noqa: ANN001
        if self.inner is None:
            raise RuntimeError("MCP transport not started")
        await self.inner(scope, receive, send)


_GZIP_SKIP_PATH = re.compile(
    r"^(?:/mcp(?:/|$)|/api/events$|/dl/|/api/users/\d+/avatar$|.*/(?:content|view|archive|thumbnail)$|/api/attachments/[^/]+/pdf/pages/)"
)
_GZIP_TYPES = (
    "application/json",
    "application/javascript",
    "text/javascript",
    "text/css",
    "text/html",
    "text/plain",
    "text/markdown",
    "image/svg+xml",
    "application/manifest+json",
)
_GZIP_MIN_BYTES = 1024
_GZIP_MAX_BYTES = 10 * 1024 * 1024


class SelectiveGZipMiddleware:
    """Compress JSON API and SPA text/JS/CSS responses >= 1 KB without touching streaming downloads,
    HTTP Range requests (iOS Safari <audio>/<video>), or MCP SSE streams."""

    def __init__(self, app):  # noqa: ANN001
        self.app = app

    async def __call__(self, scope, receive, send):  # noqa: ANN001
        if scope["type"] != "http" or scope.get("method") == "HEAD":
            return await self.app(scope, receive, send)
        if _GZIP_SKIP_PATH.match(scope.get("path", "")):
            return await self.app(scope, receive, send)
        accepts_gzip = any(
            k.lower() == b"accept-encoding" and b"gzip" in v.lower()
            for k, v in scope.get("headers", [])
        )
        if not accepts_gzip:
            return await self.app(scope, receive, send)

        started = False
        passthrough = False
        start_msg: dict | None = None
        chunks: list[bytes] = []
        total = 0

        async def send_wrapper(message):  # noqa: ANN001
            nonlocal started, passthrough, start_msg, total
            if message["type"] == "http.response.start":
                status = message["status"]
                headers = message.get("headers", [])
                hdr_map = {k.lower(): v for k, v in headers}
                ctype = hdr_map.get(b"content-type", b"").decode("latin1").split(";", 1)[0].strip().lower()
                clen_raw = hdr_map.get(b"content-length")
                clen = int(clen_raw) if clen_raw and clen_raw.isdigit() else None
                can_compress = (
                    status == 200
                    and b"content-encoding" not in hdr_map
                    and b"content-range" not in hdr_map
                    and any(ctype == t or ctype.startswith(t + "+") for t in _GZIP_TYPES)
                    and (clen is None or (_GZIP_MIN_BYTES <= clen <= _GZIP_MAX_BYTES))
                )
                if not can_compress:
                    passthrough = True
                    started = True
                    return await send(message)
                start_msg = message
                return

            if message["type"] == "http.response.body":
                if passthrough:
                    return await send(message)
                body = message.get("body", b"")
                more = message.get("more_body", False)
                if body:
                    chunks.append(body)
                    total += len(body)
                if total > _GZIP_MAX_BYTES:
                    # Exceeded cap while streaming: flush uncompressed.
                    passthrough = True
                    started = True
                    assert start_msg is not None
                    await send(start_msg)
                    await send({"type": "http.response.body", "body": b"".join(chunks), "more_body": more})
                    chunks.clear()
                    return
                if more:
                    return
                raw = b"".join(chunks)
                chunks.clear()
                assert start_msg is not None
                if len(raw) < _GZIP_MIN_BYTES:
                    started = True
                    await send(start_msg)
                    await send({"type": "http.response.body", "body": raw, "more_body": False})
                    return
                gz = gzip.compress(raw, compresslevel=5)
                if len(gz) >= len(raw):
                    started = True
                    await send(start_msg)
                    await send({"type": "http.response.body", "body": raw, "more_body": False})
                    return
                new_headers: list[tuple[bytes, bytes]] = []
                vary_seen = False
                for k, v in start_msg.get("headers", []):
                    kl = k.lower()
                    if kl == b"content-length":
                        continue
                    if kl == b"vary":
                        vary_seen = True
                        if b"accept-encoding" not in v.lower():
                            v = v + b", Accept-Encoding"
                    new_headers.append((k, v))
                new_headers.append((b"content-encoding", b"gzip"))
                new_headers.append((b"content-length", str(len(gz)).encode("ascii")))
                if not vary_seen:
                    new_headers.append((b"vary", b"Accept-Encoding"))
                started = True
                await send({"type": "http.response.start", "status": start_msg["status"], "headers": new_headers})
                await send({"type": "http.response.body", "body": gz, "more_body": False})
                return

            return await send(message)

        await self.app(scope, receive, send_wrapper)
        if not started and start_msg is not None:
            await send(start_msg)
            await send({"type": "http.response.body", "body": b"".join(chunks), "more_body": False})


def ui_build(frontend_dir: str | None) -> str | None:
    """The entry script of the web app being served (its file name carries the build hash). A page loaded
    before a deployment keeps running its old bundle until reloaded; it learns about the new one from
    the X-Convault-UI header of API responses."""
    index = Path(frontend_dir or "") / "index.html"
    if not frontend_dir or not index.is_file():
        return None
    m = re.search(r'<script[^>]*type="module"[^>]*src="([^"]+)"', index.read_text(encoding="utf-8"))
    return m.group(1) if m else None


class TenantMiddleware:
    """Resolve the active tenant schema once per HTTP request and bind it to `current_tenant`.

    Runs in the request's async coroutine context so downstream sync/async routes, `Depends(get_db)`,
    `session_scope()`, `run_in_threadpool()`, and `/mcp` all inherit the exact tenant `search_path`.
    Unauthenticated / control-plane requests keep `current_tenant = None` (fail-closed `public`).
    """

    def __init__(self, app, settings: Settings):  # noqa: ANN001
        self.app = app
        self.settings = settings

    async def __call__(self, scope, receive, send):  # noqa: ANN001
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return
        ctx = await run_in_threadpool(resolve_asgi_tenant, scope, self.settings)
        if ctx is not None:
            path = scope.get("path", "")
            # Project administration (including restore) is independently authorized.
            scope.setdefault("state", {})["cv_project_archived"] = ctx.archived
            # MCP uses POST for queries too. Its dispatcher checks each tool individually.
            read_post = scope["method"] == "POST" and (
                path.rstrip("/") == "/mcp" or re.fullmatch(
                    r"/api/(?:work-items/[^/]+/seen|attachments/[^/]+/download-url)", path))
            if (ctx.archived and scope["method"] not in ("GET", "HEAD", "OPTIONS")
                    and not read_post and not path.startswith("/api/spaces/")):
                await JSONResponse({"detail": "项目已归档，只能查看 / Archived project is read-only"},
                                   status_code=409)(scope, receive, send)
                return
            # Read-only event streams may stay open indefinitely. Other requests
            # can write originals, upload chunks or derived previews until they end.
            event_stream = scope.get("method") == "GET" and (
                scope.get("path") == "/api/events" or scope.get("path", "").rstrip("/") == "/mcp")
            guard = (space_activity(ctx.space_id) if ctx.space_id is not None and not event_stream
                     else contextlib.nullcontext(True))
            active = await run_in_threadpool(guard.__enter__)
            try:
                if not active:
                    await JSONResponse({"detail": "项目空间不可用 / space unavailable"}, status_code=404)(scope, receive, send)
                    return
                with tenant_context(ctx.user_id, ctx.schema, space_id=ctx.space_id, actor_user_id=ctx.actor_user_id):
                    await self.app(scope, receive, send)
            finally:
                with anyio.CancelScope(shield=True):
                    await run_in_threadpool(guard.__exit__, None, None, None)
        else:
            with tenant_context(None):
                await self.app(scope, receive, send)


def create_app(settings: Settings | None = None, *, staging: StagingRegistry | None = None, init_db: bool = True) -> FastAPI:
    settings = settings or get_settings()
    logging_setup.install(settings.log_level)
    settings.ensure_dirs()
    if init_db:
        schema_guard.check(init_engine(settings.database_url))  # fail closed on a newer database

    store = build_blob_store(settings)
    adapters = build_adapters()
    mcp = build_mcp(settings, store=store)
    mcp_holder = _Delegate()
    event_hub = EventHub(settings.database_url if init_db else None)

    @contextlib.asynccontextmanager
    async def lifespan(app: FastAPI):
        with control_session() as db:
            ensure_admin(db, settings.admin_username,
                         settings.admin_password.get_secret_value() if settings.admin_password else None)
        event_hub.start()
        # A session manager can only run once, so build a fresh one per lifespan.
        endpoint, session_manager = mcp_asgi(mcp, settings)
        mcp_holder.inner = endpoint
        try:
            async with session_manager.run():
                yield
        finally:
            event_hub.stop()

    docs = settings.api_docs_enabled
    app = FastAPI(title="Convault", version="0.1.0", lifespan=lifespan, redoc_url=None,
                  docs_url="/api/docs" if docs else None, openapi_url="/api/openapi.json" if docs else None)
    app.state.settings = settings
    app.state.store = store
    app.state.adapters = adapters
    app.state.staging = staging or build_registry(settings)
    app.state.ingestion = IngestionService(settings, store, adapters)
    app.state.login_throttle = LoginThrottle(settings)
    app.state.login_admission = LoginAdmission(settings)
    app.state.registration_admission = LoginAdmission(settings, registration=True)
    app.state.mcp = mcp
    app.state.events = event_hub
    app.state.board_rooms = {}
    # Queue only board DB work, never socket lifetimes or cursor previews.
    # Match the four persistent space activity connections and leave capacity
    # for chat when many tabs join or reconnect at once.
    app.state.board_db_slots = asyncio.Semaphore(4)
    app.state.ui_build = ui_build(settings.serve_frontend_dir)

    @app.exception_handler(OffsetConflict)
    async def _offset(_: Request, e: OffsetConflict):
        return JSONResponse({"detail": str(e), "received_bytes": e.received_bytes}, status_code=409)

    @app.exception_handler(CapabilityInvalid)
    async def _capability(_: Request, e: CapabilityInvalid):
        return JSONResponse({"detail": str(e)}, status_code=401)

    @app.exception_handler(PermissionDenied)
    async def _denied(_: Request, e: PermissionDenied):
        return JSONResponse({"detail": str(e)}, status_code=403)

    @app.exception_handler(RequirementConflict)
    async def _requirement_conflict(_: Request, e: RequirementConflict):
        return JSONResponse(status_code=409, content={"detail": str(e)})

    @app.exception_handler(EditConflict)
    async def _edit_conflict(_: Request, e: EditConflict):
        return JSONResponse({"detail": str(e), "code": "edit_conflict", "current": e.current}, status_code=409)

    @app.exception_handler(QuestionConflict)
    async def _question_conflict(_: Request, e: QuestionConflict):
        return JSONResponse({"detail": str(e), "code": e.code, "current_question": e.current}, status_code=409)

    @app.exception_handler(NotFound)
    async def _nf(_: Request, e: NotFound):
        return JSONResponse({"detail": str(e)}, status_code=404)

    @app.exception_handler(Invalid)
    async def _inv(_: Request, e: Invalid):
        return JSONResponse({"detail": str(e)}, status_code=400)

    @app.exception_handler(TooLarge)
    async def _big(_: Request, e: TooLarge):
        return JSONResponse({"detail": str(e)}, status_code=413)

    @app.exception_handler(RecentAction)
    async def _recent(_: Request, e: RecentAction):
        return JSONResponse({"detail": str(e)}, status_code=429, headers={"Retry-After": str(e.seconds)})

    @app.exception_handler(TooBusy)
    async def _busy(_: Request, e: TooBusy):
        return JSONResponse({"detail": str(e)}, status_code=429, headers={"Retry-After": "60"})

    @app.exception_handler(QuotaExceeded)
    async def _quota(_: Request, e: QuotaExceeded):
        return JSONResponse({"detail": str(e)}, status_code=507)

    @app.middleware("http")
    async def security_headers(request: Request, call_next):
        resp = await call_next(request)
        resp.headers.setdefault("X-Content-Type-Options", "nosniff")
        resp.headers.setdefault("X-Frame-Options", "DENY")
        resp.headers.setdefault("Referrer-Policy", "no-referrer")
        resp.headers.setdefault("Cross-Origin-Opener-Policy", "same-origin")
        resp.headers.setdefault("Permissions-Policy", "camera=(), microphone=(self), geolocation=(), payment=()")
        if settings.secure_cookies:
            # This hostname only: no includeSubDomains, so sibling sites are unaffected.
            resp.headers.setdefault("Strict-Transport-Security", "max-age=31536000")
        if request.url.path.startswith("/api/") and "cache-control" not in resp.headers:
            resp.headers["Cache-Control"] = "no-store"
        if request.url.path.startswith("/api/") and app.state.ui_build:
            resp.headers["X-Convault-UI"] = app.state.ui_build  # an open page compares it with its own bundle
        return resp

    app.include_router(routes_core.router)
    app.include_router(routes_boards.router)
    app.include_router(routes_clip.router)
    app.include_router(routes_exports.router)
    app.include_router(routes_admin.router)
    app.include_router(routes_recorder.router)
    app.include_router(routes_work.router)
    from .api import routes_collaboration, routes_requirements
    app.include_router(routes_collaboration.router)
    app.include_router(routes_requirements.router)
    app.include_router(routes_schedules.router)
    app.include_router(routes_steward.router)
    app.include_router(routes_consultations.router)
    app.include_router(routes_share.router)
    app.include_router(routes_ingest.router)
    app.include_router(routes_invitations.router)
    app.include_router(routes_users.router)
    app.include_router(routes_organizations.router)
    app.include_router(routes_spaces.router)
    app.router.routes.append(Route("/mcp", endpoint=mcp_holder, methods=["GET", "POST", "DELETE"]))
    app.add_api_route(PREVIEW_PREFIX, design_preview_root, methods=["GET"], include_in_schema=False)
    app.add_api_route(f"{PREVIEW_PREFIX}/{{path:path}}", design_preview, include_in_schema=False,
                      methods=["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"])

    async def share_target_fallback(request: Request):
        """Fallback when Web Share Target hits the server before sw.js intercepts it."""
        qs = request.url.query
        return RedirectResponse(url=f"/#/share?{qs}" if qs else "/#/share", status_code=303)

    app.add_api_route("/share-target", share_target_fallback, methods=["GET", "POST"], include_in_schema=False)

    app.add_middleware(TenantMiddleware, settings=settings)
    app.add_middleware(SelectiveGZipMiddleware)
    app.add_middleware(BodyLimit, settings=settings)
    app.add_middleware(request_trace.RequestTrace)

    if settings.serve_frontend_dir and Path(settings.serve_frontend_dir).is_dir():
        root = Path(settings.serve_frontend_dir).resolve()

        @app.api_route("/{path:path}", methods=["GET", "HEAD"], include_in_schema=False)
        async def spa(path: str):
            if path.startswith(("api/", "mcp", "dl/")):
                return JSONResponse({"detail": "Not Found"}, status_code=404)
            if path == "assets" or path.startswith("assets/"):
                headers = {"Cache-Control": "public, max-age=31536000, immutable"}
                try:
                    candidate = (root / path).resolve()
                    if (root / "assets") in candidate.parents and candidate.is_file():
                        return FileResponse(candidate, headers=headers)
                except (OSError, RuntimeError, ValueError):
                    pass  # Invalid path or symlink loop.
                name = path.removeprefix("assets/")
                body = await run_in_threadpool(read_asset, settings.ui_asset_archive, name)
                if body is not None:
                    media_type = "text/css" if name.endswith(".css") else "text/javascript"
                    return Response(body, media_type=media_type, headers=headers)
                return JSONResponse({"detail": "Not Found"}, status_code=404, headers={"Cache-Control": "no-store"})
            candidate = (root / path).resolve()
            if path and candidate.is_file() and root in candidate.parents:
                headers = {"Cache-Control": "no-cache"} if path in ("sw.js", "manifest.json", "apple-clients.json") else {}
                if path == "html-sandbox.html":
                    # Fixed shell only. Attachment routes and the app retain their independent policies.
                    headers = {
                        "Cache-Control": "no-store", "X-Frame-Options": "SAMEORIGIN",
                        "Content-Security-Policy": HTML_SANDBOX_CSP,
                        "X-DNS-Prefetch-Control": "off",
                        "Permissions-Policy": (
                            "camera=(), microphone=(), geolocation=(), payment=(), display-capture=(), "
                            "clipboard-read=(), clipboard-write=(), fullscreen=(), usb=(), serial=(), hid=()"
                        ),
                    }
                return FileResponse(candidate, headers=headers)
            if path == "apple-clients.json":
                # A missing native release manifest must never look like a successful SPA response.
                return JSONResponse({"detail": "Not Found"}, status_code=404, headers={"Cache-Control": "no-store"})
            return FileResponse(root / "index.html", headers={"Content-Security-Policy": SPA_CSP, "Cache-Control": "no-cache"})

    return app


def app_factory() -> FastAPI:  # uvicorn --factory app.main:app_factory
    return create_app()
