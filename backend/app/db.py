from __future__ import annotations

import re
import threading
from collections.abc import Iterator
from contextlib import contextmanager, nullcontext
from contextvars import ContextVar
from dataclasses import dataclass, field

from fastapi import Depends, HTTPException
from sqlalchemy import create_engine, event, text
from sqlalchemy.engine import Connection, Engine
from sqlalchemy.orm import Session, sessionmaker

TENANT_SCHEMA_RE = re.compile(r"^(?:u|s)_[1-9][0-9]*$")


@dataclass(frozen=True)
class TenantCtx:
    user_id: int | None
    schema: str
    space_id: int | None = None
    actor_user_id: int | None = None
    archived: bool = False

    @property
    def is_space(self) -> bool:
        return self.space_id is not None


current_tenant: ContextVar[TenantCtx | None] = ContextVar("current_tenant", default=None)

_engine: Engine | None = None
_activity_engine: Engine | None = None
_SessionLocal: sessionmaker[Session] | None = None


@dataclass
class _SpaceSharedSlot:
    lock: threading.Lock = field(default_factory=threading.Lock)
    conn: Connection | None = None
    refs: int = 0


_slots_lock = threading.Lock()
_space_slots: dict[int, _SpaceSharedSlot] = {}


def _get_space_slot(space_id: int) -> _SpaceSharedSlot:
    with _slots_lock:
        slot = _space_slots.get(space_id)
        if slot is None:
            slot = _SpaceSharedSlot()
            _space_slots[space_id] = slot
        return slot


def _release_shared_conn(conn: Connection, space_id: int) -> None:
    try:
        unlocked = conn.scalar(
            text("SELECT pg_advisory_unlock_shared(hashtext('convault.space_lifecycle'), :sid)"),
            {"sid": space_id},
        )
        if not unlocked:
            conn.invalidate()
    except Exception:  # noqa: BLE001 — drop raw TCP connection so PostgreSQL releases session locks
        conn.invalidate()
    finally:
        conn.close()


def _reset_space_slots() -> None:
    with _slots_lock:
        slots = list(_space_slots.items())
        _space_slots.clear()
    for sid, slot in slots:
        with slot.lock:
            conn = slot.conn
            slot.conn = None
            slot.refs = 0
            if conn is not None:
                _release_shared_conn(conn, sid)


def tenant_schema_for(user_id: int) -> str:
    if not isinstance(user_id, int) or user_id < 1:
        raise ValueError(f"invalid tenant user_id: {user_id!r}")
    return f"u_{user_id}"


def space_schema_for(space_id: int) -> str:
    if not isinstance(space_id, int) or space_id < 1:
        raise ValueError(f"invalid space_id: {space_id!r}")
    return f"s_{space_id}"


def validate_tenant_schema(schema: str) -> str:
    if not TENANT_SCHEMA_RE.fullmatch(schema or ""):
        raise ValueError(f"invalid tenant schema: {schema!r}")
    return schema


def get_current_tenant() -> TenantCtx | None:
    return current_tenant.get()


@contextmanager
def tenant_context(
    user_id: int | None,
    schema: str | None = None,
    *,
    space_id: int | None = None,
    actor_user_id: int | None = None,
) -> Iterator[TenantCtx | None]:
    """Bind the active tenant schema (`u_<id>` or `s_<id>`) to this execution context."""
    if user_id is None and space_id is None:
        tok = current_tenant.set(None)
        try:
            yield None
        finally:
            current_tenant.reset(tok)
        return
    if space_id is not None:
        resolved = validate_tenant_schema(schema or space_schema_for(space_id))
        ctx = TenantCtx(user_id=None, schema=resolved, space_id=space_id, actor_user_id=actor_user_id)
    else:
        assert user_id is not None
        resolved = validate_tenant_schema(schema or tenant_schema_for(user_id))
        ctx = TenantCtx(user_id=user_id, schema=resolved, space_id=None, actor_user_id=actor_user_id or user_id)
    tok = current_tenant.set(ctx)
    try:
        yield ctx
    finally:
        current_tenant.reset(tok)


@contextmanager
def space_context(space_id: int, schema: str | None = None, *, actor_user_id: int | None = None,
                  allow_inactive: bool = False) -> Iterator[TenantCtx]:
    # Hold across DB commits AND filesystem/network writes, including expired job leases.
    with (nullcontext(True) if allow_inactive else space_activity(space_id)) as active:
        if not active:
            raise HTTPException(404, "项目空间不可用 / space unavailable")
        with tenant_context(None, schema or space_schema_for(space_id), space_id=space_id, actor_user_id=actor_user_id) as ctx:
            assert ctx is not None
            yield ctx


@contextmanager
def space_session(space_id: int, schema: str | None = None, *, actor_user_id: int | None = None,
                  allow_inactive: bool = False) -> Iterator[Session]:
    """Transactional scope explicitly bound to one shared project space schema (`s_<id>`)."""
    with space_context(space_id, schema, actor_user_id=actor_user_id, allow_inactive=allow_inactive):
        with session_scope() as s:
            yield s


@event.listens_for(Session, "after_begin")
def _apply_tenant_search_path(session: Session, transaction, connection) -> None:  # noqa: ANN001
    """Enforce per-transaction PostgreSQL search_path.

    Runs on EVERY top-level transaction begin (including after mid-service `db.commit()` calls).
    When no tenant is bound, sets `search_path` to `public` (which holds no tenant tables),
    failing closed with `UndefinedTable` if any code accidentally queries a tenant table.
    """
    ctx = current_tenant.get()
    if ctx is not None:
        validate_tenant_schema(ctx.schema)
        connection.execute(text(f"SET LOCAL search_path TO {ctx.schema}, public"))
    else:
        connection.execute(text("SET LOCAL search_path TO public"))


def init_engine(database_url: str) -> Engine:
    global _engine, _activity_engine, _claim_engine, _SessionLocal
    _reset_space_slots()
    if _engine is not None:
        _engine.dispose()
    # No server-side prepared statements (psycopg prepares a query after 5 executions): a generic
    # plan cannot see the search pattern, and for ILIKE over the trigram indexes it may scan a whole
    # index where the specific plan takes milliseconds. Also prevents cross-search_path plan caching.
    _engine = create_engine(database_url, pool_pre_ping=True, pool_size=10, max_overflow=20, future=True,
                            connect_args={"prepare_threshold": None})
    if _activity_engine is not None:
        _activity_engine.dispose()
    if "_claim_engine" in globals() and _claim_engine is not None:
        _claim_engine.dispose()
    # Independent AUTOCOMMIT pool for session-level advisory locks: holds zero open SQL transactions
    # (never `idle in transaction`, never blocks PostgreSQL VACUUM), and concurrent requests for the
    # same space multiplex onto one shared session lock connection per space.
    _activity_engine = create_engine(
        database_url,
        pool_pre_ping=True,
        pool_size=4,
        max_overflow=16,
        isolation_level="AUTOCOMMIT",
        connect_args={"prepare_threshold": None},
    )
    # Disjoint transactional pool for outer `shared_claim_lock` so advisory-lock waiters can never
    # starve a lock holder's inner `session_scope()` checkout on `_engine`. Kept small: it only holds
    # claim waiters. (The main and activity pools keep their long-standing sizes: activity connections
    # are held for whole uploads/streams, so shrinking that pool would stall unrelated spaces.)
    _claim_engine = create_engine(
        database_url,
        pool_pre_ping=True,
        pool_size=2,
        max_overflow=10,
        future=True,
        connect_args={"prepare_threshold": None},
    )
    _SessionLocal = sessionmaker(bind=_engine, expire_on_commit=False, future=True)
    return _engine


def get_claim_lock_engine():  # noqa: ANN201
    assert "_claim_engine" in globals() and _claim_engine is not None, "init_engine() not called"
    return _claim_engine


@contextmanager
def space_activity(space_id: int, *, deleting: bool = False) -> Iterator[bool]:
    """Shared operation lifetime / exclusive cleanup lock; never wait for another operation.

    Uses AUTOCOMMIT session-level advisory locks so long-running uploads, exports, or media streams
    never hold open SQL transactions (`idle in transaction`), and multiplexes concurrent shared
    readers/writers of the same `space_id` within one process onto a single DB connection.
    """
    space_schema_for(space_id)
    assert _activity_engine is not None and _engine is not None, "init_engine() not called"

    if deleting:
        slot = _get_space_slot(space_id)
        with slot.lock:
            if slot.refs > 0:
                yield False
                return
        conn = _activity_engine.connect()
        locked = False
        try:
            locked = bool(
                conn.scalar(
                    text("SELECT pg_try_advisory_lock(hashtext('convault.space_lifecycle'), :sid)"),
                    {"sid": space_id},
                )
            )
            yield locked
        finally:
            try:
                if locked:
                    ok = conn.scalar(
                        text("SELECT pg_advisory_unlock(hashtext('convault.space_lifecycle'), :sid)"),
                        {"sid": space_id},
                    )
                    if not ok:
                        conn.invalidate()
            except Exception:  # noqa: BLE001
                conn.invalidate()
            finally:
                conn.close()
        return

    slot = _get_space_slot(space_id)
    acquired = False
    need_recheck = False
    with slot.lock:
        if slot.refs == 0:
            conn = _activity_engine.connect()
            try:
                row = conn.execute(
                    text(
                        "SELECT locked, locked AND COALESCE((SELECT status = 'active' FROM core.spaces WHERE id = :sid), false) "
                        "FROM pg_try_advisory_lock_shared(hashtext('convault.space_lifecycle'), :sid) AS locked"
                    ),
                    {"sid": space_id},
                ).one()
                locked, active = bool(row[0]), bool(row[1])
            except BaseException:
                conn.invalidate()
                conn.close()
                raise
            if active:
                slot.conn = conn
                slot.refs = 1
                acquired = True
            else:
                if locked:
                    _release_shared_conn(conn, space_id)
                else:
                    conn.close()
        else:
            slot.refs += 1
            acquired = True
            need_recheck = True

    if not acquired:
        yield False
        return

    if need_recheck:
        try:
            with _engine.connect() as check_conn:
                still_active = bool(
                    check_conn.scalar(
                        text("SELECT status = 'active' FROM core.spaces WHERE id = :sid"),
                        {"sid": space_id},
                    )
                )
        except BaseException:
            with slot.lock:
                slot.refs -= 1
                if slot.refs == 0 and slot.conn is not None:
                    c, slot.conn = slot.conn, None
                    _release_shared_conn(c, space_id)
            raise
        if not still_active:
            with slot.lock:
                slot.refs -= 1
                if slot.refs == 0 and slot.conn is not None:
                    c, slot.conn = slot.conn, None
                    _release_shared_conn(c, space_id)
            yield False
            return

    try:
        yield True
    finally:
        with slot.lock:
            slot.refs -= 1
            if slot.refs == 0 and slot.conn is not None:
                c, slot.conn = slot.conn, None
                _release_shared_conn(c, space_id)


def get_engine() -> Engine:
    assert _engine is not None, "init_engine() not called"
    return _engine


def new_session() -> Session:
    assert _SessionLocal is not None, "init_engine() not called"
    return _SessionLocal()


@contextmanager
def session_scope() -> Iterator[Session]:
    """Transactional scope: commit on success, rollback on error."""
    s = new_session()
    try:
        yield s
        s.commit()
    except BaseException:
        s.rollback()
        raise
    finally:
        s.close()


@contextmanager
def control_session() -> Iterator[Session]:
    """Transactional scope strictly on the `core` schema (fail-closed for tenant tables)."""
    with tenant_context(None):
        with session_scope() as s:
            yield s


@contextmanager
def tenant_session(user_id: int, schema: str | None = None) -> Iterator[Session]:
    """Transactional scope explicitly bound to one user's tenant schema."""
    with tenant_context(user_id, schema):
        with session_scope() as s:
            yield s


def get_db() -> Iterator[Session]:
    """FastAPI dependency; routes take it as `DB` (below)."""
    s = new_session()
    try:
        yield s
        s.commit()
    except BaseException:
        s.rollback()
        raise
    finally:
        s.close()


# The session a route takes: `db: Session = DB`. scope="function" ends get_db, and so commits, before the
# response is sent. With FastAPI's default ("request") a yield dependency ends after the response: a client
# could read back an id it had just been given before its row was committed (GET /api/exports/{id} answered
# 404 right after the POST created it, 2026-11-14), and a commit that failed would follow a success response.
DB = Depends(get_db, scope="function")


@contextmanager
def routed_session(ctx: TenantCtx) -> Iterator[Session]:
    """Open the exact personal or project schema resolved from a credential."""
    if ctx.space_id is not None:
        with space_session(ctx.space_id, ctx.schema, actor_user_id=ctx.actor_user_id) as db:
            yield db
    else:
        with tenant_context(ctx.user_id, ctx.schema, actor_user_id=ctx.actor_user_id), session_scope() as db:
            yield db
