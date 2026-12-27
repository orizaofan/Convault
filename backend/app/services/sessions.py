"""Signed-in browsers of one account: list them and end any of them (Settings › Account)."""

from __future__ import annotations

import re
from typing import Any

from sqlalchemy import select, update
from sqlalchemy.orm import Session

from .. import clock
from ..models import User, WebSession
from ..security import revoke_user_download_grants, sha256_hex
from .conversations import NotFound, iso

# Order matters: most browsers also claim to be Chrome or Safari.
_BROWSERS = [
    (r"MicroMessenger/", "WeChat"), (r"Lark/|Feishu/", "Feishu"), (r"Edg(?:e|A|iOS)?/", "Edge"),
    (r"OPR/|Opera", "Opera"), (r"SamsungBrowser/", "Samsung Internet"), (r"Firefox/|FxiOS/", "Firefox"),
    (r"Chrome/|CriOS/|Chromium/", "Chrome"), (r"Version/[\d.]+.*Safari/", "Safari"),
]
_SYSTEMS = [
    (r"iPhone|iPod", "iPhone", "phone"), (r"iPad", "iPad", "tablet"),
    (r"Android.*Mobile", "Android", "phone"), (r"Android", "Android", "tablet"),
    (r"Windows", "Windows", "computer"), (r"Mac OS X|Macintosh", "macOS", "computer"),
    (r"CrOS", "ChromeOS", "computer"), (r"Linux|X11", "Linux", "computer"),
]


def describe(user_agent: str | None) -> dict[str, str | None]:
    """Browser, system and device kind from a User-Agent. It is what the client claimed, not proof."""
    ua = user_agent or ""
    browser = next((name for pattern, name in _BROWSERS if re.search(pattern, ua)), None)
    system, kind = next(((name, k) for pattern, name, k in _SYSTEMS if re.search(pattern, ua)), (None, "unknown"))
    return {"browser": browser, "system": system, "kind": kind}


def _ref(session_id: str) -> str:
    # The stored id is the hash of a live credential, so the page gets a value derived from it instead.
    return sha256_hex("session-ref:" + session_id)[:32]


def _live(db: Session, user_id: int) -> list[WebSession]:
    return list(db.scalars(
        select(WebSession)
        .where(WebSession.user_id == user_id, WebSession.revoked_at.is_(None), WebSession.expires_at > clock.now())
        .order_by(WebSession.last_seen_at.desc(), WebSession.id)
    ))


def list_sessions(db: Session, user_id: int, current_id: str | None) -> list[dict[str, Any]]:
    """The current browser first, then the most recently used."""
    items = [
        {"id": _ref(s.id), "current": s.id == current_id, **describe(s.user_agent),
         "created_at": iso(s.created_at), "last_seen_at": iso(s.last_seen_at)}
        for s in _live(db, user_id)
    ]
    return sorted(items, key=lambda i: not i["current"])


def _end(db: Session, user_id: int, ids: list[str]) -> int:
    if not ids:
        return 0
    ended = db.execute(
        update(WebSession)
        .where(WebSession.user_id == user_id, WebSession.id.in_(ids), WebSession.revoked_at.is_(None))
        .values(revoked_at=clock.now())
    ).rowcount
    user = db.get(User, user_id)
    if ended and user is not None:
        # A grant does not record which browser asked for it, so all of this account's links end.
        revoke_user_download_grants(user.id, user.tenant_schema, user.status)
    return ended


def end_session(db: Session, user_id: int, ref: str, current_id: str | None) -> None:
    target = next((s.id for s in _live(db, user_id) if _ref(s.id) == ref and s.id != current_id), None)
    if target is None:
        raise NotFound("session not found")
    _end(db, user_id, [target])


def end_other_sessions(db: Session, user_id: int, current_id: str | None) -> int:
    return _end(db, user_id, [s.id for s in _live(db, user_id) if s.id != current_id])
