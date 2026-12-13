"""Temporary design preview: /design-preview/… is forwarded to an isolated preview copy of Convault (its
own database with synthetic data) for the signed-in web user only. Production data never passes through:
the copy has no access to this database or storage, and nothing it sends can set a cookie here.

Off unless design_preview_url and design_preview_secret are set. The copy trusts the secret as its own
web user (design_preview_trust_secret on its side) because this route has already authenticated the user
and, for writes, checked the same-origin and CSRF rules exactly as for any other request."""

from __future__ import annotations

import httpx2
from fastapi import HTTPException, Request
from fastapi.responses import RedirectResponse, StreamingResponse
from starlette.background import BackgroundTask
from starlette.concurrency import run_in_threadpool

from ..security.auth import PREVIEW_AUTH_HEADER, authenticate

PREFIX = "/design-preview"
# Not forwarded upstream: this site's credentials, and hop-by-hop headers.
DROP_UP = {"host", "cookie", "authorization", "connection", "keep-alive", "transfer-encoding", "upgrade", "te",
           "proxy-authorization", PREVIEW_AUTH_HEADER}
# Not passed back: the copy may not set cookies on this site; hop-by-hop headers.
DROP_DOWN = {"set-cookie", "connection", "keep-alive", "transfer-encoding", "upgrade", "te", "trailer"}


def _client(request: Request) -> httpx2.AsyncClient:
    c = getattr(request.app.state, "design_preview_client", None)
    if c is None:
        c = httpx2.AsyncClient(timeout=httpx2.Timeout(120.0, connect=5.0), follow_redirects=False)
        request.app.state.design_preview_client = c
    return c


async def design_preview(request: Request, path: str = ""):
    s = request.app.state.settings
    if not s.design_preview_url or s.design_preview_secret is None:
        raise HTTPException(status_code=404, detail="Not Found")
    p = await run_in_threadpool(authenticate, request)
    if p is None or p.kind != "user":
        if request.method == "GET" and not path.startswith(("api/", "dl/")):
            return RedirectResponse("/", status_code=303)  # sign in to Convault first
        raise HTTPException(status_code=401, detail="Authentication required")
    if not p.is_admin:
        raise HTTPException(status_code=403, detail="Admin access required")
    url = f"{s.design_preview_url.rstrip('/')}/{path}"
    if request.url.query:
        url += f"?{request.url.query}"
    headers = {k: v for k, v in request.headers.items() if k.lower() not in DROP_UP}
    headers[PREVIEW_AUTH_HEADER] = s.design_preview_secret.get_secret_value()
    client = _client(request)
    body = request.stream() if request.method not in ("GET", "HEAD") else None
    try:
        upstream = await client.send(client.build_request(request.method, url, headers=headers, content=body), stream=True)
    except httpx2.HTTPError:
        raise HTTPException(status_code=502, detail="设计预览暂时不可用（预览副本没有运行）") from None
    out = {k: v for k, v in upstream.headers.items() if k.lower() not in DROP_DOWN}
    return StreamingResponse(upstream.aiter_raw(), status_code=upstream.status_code, headers=out,
                             background=BackgroundTask(upstream.aclose))


async def design_preview_root(request: Request):
    return RedirectResponse(f"{PREFIX}/", status_code=308)
