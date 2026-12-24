"""Lightweight cross-process real-time event bus backed by PostgreSQL LISTEN / NOTIFY.

Mutations emit tiny JSON notifications (`SELECT pg_notify('convault_events', payload)`) inside the
same database transaction so:
  - Clients only hear about committed changes (rolled-back transactions emit nothing).
  - Events from `app`, `worker`, and `indexer` all reach connected browsers with zero extra services
    (no Redis, ~0% idle CPU).
  - Payloads contain ONLY resource kind and IDs — never message text, filenames, or credentials.
"""

from __future__ import annotations

import asyncio
import json
import logging
import threading
import time
from typing import Any

import psycopg
from sqlalchemy import text
from sqlalchemy.orm import Session

from .db import get_current_tenant

log = logging.getLogger(__name__)

CHANNEL = "convault_events"
MAX_QUEUE = 64


def publish_event(
    db: Session,
    kind: str,
    conversation_id: str | None = None,
    *,
    user_id: int | None = None,
    space_id: int | None = None,
    **extra: Any,
) -> None:
    """Persist relevant agent attention with the mutation, then emit a best-effort PostgreSQL NOTIFY."""
    # Historical data repairs run before the current attention tables exist and
    # must not wake agents for changes made by a migration.
    if db.info.get("suppress_events"):
        return
    uid = user_id
    sid = space_id
    if uid is None and sid is None:
        ctx = get_current_tenant()
        if ctx is None:
            return
        if ctx.is_space:
            sid = ctx.space_id
        else:
            uid = ctx.user_id
    payload_dict: dict[str, Any] = {"kind": kind}
    if sid is not None:
        payload_dict["_sid"] = sid
    # A member-specific event must match both the workspace and the user.
    if uid is not None:
        payload_dict["_uid"] = uid
    if sid is None and uid is None:
        return
    if conversation_id:
        payload_dict["conversation_id"] = conversation_id
    if kind in ("message", "work"):
        from .services.attention import observe
        observe(db, kind, conversation_id, extra)
    for k, v in extra.items():
        if v is not None:
            payload_dict[k] = v
    payload = json.dumps(payload_dict, ensure_ascii=False, separators=(",", ":"))
    if len(payload.encode("utf-8")) > 512:
        return
    try:
        db.execute(text("SELECT pg_notify(:ch, :pl)"), {"ch": CHANNEL, "pl": payload})
    except Exception:  # noqa: BLE001 — non-Postgres test / unexpected error must never fail writes
        log.debug("pg_notify skipped", exc_info=True)


def _psycopg_dsn(sqlalchemy_url: str) -> str:
    """Convert `postgresql+psycopg://...` into a plain libpq URI for psycopg.connect()."""
    if sqlalchemy_url.startswith("postgresql+psycopg://"):
        return "postgresql://" + sqlalchemy_url[len("postgresql+psycopg://") :]
    return sqlalchemy_url


class EventHub:
    """Fans out PostgreSQL NOTIFY events to connected SSE clients, isolated per user_id or space_id."""

    def __init__(self, database_url: str | None = None):
        self._dsn = _psycopg_dsn(database_url) if database_url else None
        self._lock = threading.Lock()
        self._subs: dict[int, dict[asyncio.Queue[str], asyncio.AbstractEventLoop]] = {}
        # space_id -> {queue: (loop, user_id)} so kick_member() can disconnect a removed member immediately.
        self._space_subs: dict[int, dict[asyncio.Queue[str], tuple[asyncio.AbstractEventLoop, int]]] = {}
        self._stop = threading.Event()
        self._thread: threading.Thread | None = None

    def start(self) -> None:
        if not self._dsn or self._thread is not None:
            return
        self._stop.clear()
        self._thread = threading.Thread(target=self._listen_loop, name="convault-events-listen", daemon=True)
        self._thread.start()

    def stop(self) -> None:
        self._stop.set()
        t = self._thread
        self._thread = None
        if t is not None and t.is_alive():
            t.join(timeout=3.0)

    def subscribe(self, user_id: int, loop: asyncio.AbstractEventLoop, *, space_id: int | None = None) -> asyncio.Queue[str]:
        q: asyncio.Queue[str] = asyncio.Queue(maxsize=MAX_QUEUE)
        with self._lock:
            if space_id is not None:
                self._space_subs.setdefault(space_id, {})[q] = (loop, user_id)
            else:
                self._subs.setdefault(user_id, {})[q] = loop
        return q

    def unsubscribe(self, user_id: int, q: asyncio.Queue[str], *, space_id: int | None = None) -> None:
        with self._lock:
            if space_id is not None:
                bucket = self._space_subs.get(space_id)
                if bucket is not None:
                    bucket.pop(q, None)
                    if not bucket:
                        self._space_subs.pop(space_id, None)
            else:
                bucket = self._subs.get(user_id)
                if bucket is not None:
                    bucket.pop(q, None)
                    if not bucket:
                        self._subs.pop(user_id, None)

    def kick_member(self, space_id: int, user_id: int) -> None:
        """Immediately disconnect any live SSE streams a removed member holds on `space_id`."""
        to_kick: list[tuple[asyncio.Queue[str], asyncio.AbstractEventLoop]] = []
        with self._lock:
            bucket = self._space_subs.get(space_id)
            if bucket is not None:
                for q, (loop, uid) in list(bucket.items()):
                    if uid == user_id:
                        to_kick.append((q, loop))
                        bucket.pop(q, None)
                if not bucket:
                    self._space_subs.pop(space_id, None)
        for q, loop in to_kick:
            try:
                loop.call_soon_threadsafe(self._push_nonblocking, q, "")
            except RuntimeError:
                pass

    def broadcast(self, payload: str) -> None:
        try:
            data = json.loads(payload)
        except Exception:  # noqa: BLE001
            return
        if not isinstance(data, dict):
            return
        sid = data.pop("_sid", None)
        uid = data.pop("_uid", None)
        if isinstance(sid, int):
            clean = json.dumps(data, ensure_ascii=False, separators=(",", ":"))
            with self._lock:
                items = list(self._space_subs.get(sid, {}).items())
            for q, (loop, member_uid) in items:
                if uid is not None and uid != member_uid:
                    continue
                try:
                    loop.call_soon_threadsafe(self._push_nonblocking, q, clean)
                except RuntimeError:
                    self.unsubscribe(member_uid, q, space_id=sid)
            return
        if not isinstance(uid, int):
            return
        clean = json.dumps(data, ensure_ascii=False, separators=(",", ":"))
        with self._lock:
            items = list(self._subs.get(uid, {}).items())
        for q, loop in items:
            try:
                loop.call_soon_threadsafe(self._push_nonblocking, q, clean)
            except RuntimeError:
                self.unsubscribe(uid, q)

    @staticmethod
    def _push_nonblocking(q: asyncio.Queue[str], payload: str) -> None:
        if q.full():
            try:
                q.get_nowait()
            except asyncio.QueueEmpty:
                pass
        try:
            q.put_nowait(payload)
        except asyncio.QueueFull:
            pass

    def _listen_loop(self) -> None:
        assert self._dsn is not None
        backoff = 1.0
        while not self._stop.is_set():
            conn = None
            try:
                conn = psycopg.connect(self._dsn, autocommit=True, connect_timeout=5)
                conn.execute(f"LISTEN {CHANNEL}")
                backoff = 1.0
                log.info("SSE event listener connected to PostgreSQL channel %s", CHANNEL)
                while not self._stop.is_set():
                    for n in conn.notifies(timeout=0.5):
                        if n.payload:
                            self.broadcast(n.payload)
            except Exception as exc:  # noqa: BLE001
                if not self._stop.is_set():
                    log.warning("SSE listener reconnecting after error: %s", exc)
                    self._stop.wait(backoff)
                    backoff = min(backoff * 2, 15.0)
            finally:
                if conn is not None:
                    try:
                        conn.close()
                    except Exception:  # noqa: BLE001
                        pass
