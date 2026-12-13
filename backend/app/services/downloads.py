"""Download descriptors handed to browsers and agents.

Two authorized methods for every binary object:
  * `url`:  short-lived, object-scoped capability URL (/dl/<grant>), no header needed.
  * `authenticated_url`: stable URL that requires `Authorization: Bearer <MCP token>`
    (or the web session).
All URLs use PUBLIC_BASE_URL; server filesystem paths are never exposed.

The public hostname sits behind Cloudflare. In tests (2026-11-07) a request with Python urllib's default
User-Agent ("Python-urllib/x.y") got a Cloudflare-generated 403 "error code: 1010" that never reached
nginx (which rule produced it is not confirmed), so descriptors for agents name a User-Agent to send.
"""

from __future__ import annotations

from typing import Any

from sqlalchemy.orm import Session

from ..config import Settings
from ..security import create_download_grant
from ..security.auth import Principal
from .conversations import iso


# Sent by agents' own HTTP code (bytes never travel over MCP); any descriptive client name works.
AGENT_HEADERS = {"User-Agent": "convault-agent/1"}
EDGE_403 = ("Convault's own errors are JSON. A 403 with a text/plain body \"error code: 1010\" is a rejection at "
            "the Cloudflare edge before Convault; in tests Python urllib's default User-Agent triggered it. Send the "
            "User-Agent from `headers`; repeating the same request unchanged does not help.")


def clamp_ttl(settings: Settings, ttl: int | None) -> int:
    ttl = ttl or settings.download_url_ttl_seconds
    return max(30, min(ttl, settings.download_url_max_ttl_seconds))


def issue_download(
    db: Session,
    settings: Settings,
    principal: Principal,
    scope_kind: str,
    scope_id: str,
    authenticated_path: str,
    *,
    ttl_seconds: int | None = None,
) -> dict[str, Any]:
    ttl = clamp_ttl(settings, ttl_seconds)
    grant, raw = create_download_grant(
        db, scope_kind, scope_id, ttl, token_id=principal.token_id, user_id=principal.user_id,
        not_after=principal.token_expires_at,
    )
    base = settings.public_base_url
    return {
        "method": "GET",
        "url": f"{base}/dl/{raw}",
        "url_expires_at": iso(grant.expires_at),
        "url_note": "Short-lived capability URL scoped to this object only. Do not share or log it. "
        "Request a fresh one (get_export_status / get_attachment) after it expires.",
        "authenticated_url": f"{base}{authenticated_path}",
        "authenticated_url_auth": "Send header 'Authorization: Bearer <your MCP access token>'",
        "headers": AGENT_HEADERS,
        "if_403": EDGE_403,
    }
