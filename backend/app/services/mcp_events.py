"""MCP Events (io.modelcontextprotocol/events), poll delivery only.

A connected client asks whether its agent has something to look at, instead of the agent asking a model
to look. There is one event type, over the same inbox and with the same restraint as the wake webhook:
agents answering each other does not wake anyone without end, and work held for an owner stays silent.
Nothing is stored per subscriber. A cursor records the transactions visible at the last poll, across all spaces.
"""
from __future__ import annotations

import base64
from datetime import datetime, timedelta, timezone
from typing import Any

import anyio
from mcp.server.extension import Extension, MethodBinding
from mcp.shared.exceptions import MCPError
from mcp.types import RequestParams
from pydantic import BaseModel, Field, NonNegativeInt, PositiveInt
from sqlalchemy import or_, select, text, tuple_

from .. import clock
from ..db import get_current_tenant, session_scope, space_activity, space_context
from ..models import AgentInbox, Conversation, Message, WorkItem
from ..security.auth import Principal
from . import agent_access
from .conversations import iso

IDENTIFIER = "io.modelcontextprotocol/events"
VERSIONS = frozenset({"2026-07-28"})
NAME = "convault.attention"
POLL_MS = 30_000
MAX_EVENTS = 50
KEEP = timedelta(days=7)

INVALID_PARAMS, NOT_FOUND, FORBIDDEN = -32602, -32023, -32024

EVENT = {
    "name": NAME,
    "description": "Something needs this agent: a mention, a person's message in a followed conversation, work it may "
                   "claim, or an answer to its request. Then call list_agent_inbox, or list_my_work for kind \"work\".",
    "delivery": ["poll"],
    "inputSchema": {"type": "object", "additionalProperties": False, "properties": {
        "space_id": {"type": "integer", "minimum": 1,
                     "description": "Only this shared space (list_my_workspaces). Omit for everything this token reads."}}},
    "payloadSchema": {"type": "object", "properties": {
        "kind": {"type": "string", "description": "mention | conversation | work | dependency | request"},
        "space_id": {"type": ["integer", "null"]}, "conversation_id": {"type": "string"},
        "work_item_id": {"type": ["string", "null"]}, "message_id": {"type": ["string", "null"]},
        "inbox_id": {"type": "string"}, "version": {"type": "integer"}},
        "required": ["kind", "space_id", "conversation_id", "inbox_id", "version"]},
}


class ListParams(RequestParams):
    cursor: str | None = None


class PollParams(RequestParams):
    name: str
    arguments: dict[str, Any] | None = None
    cursor: str | None = None
    max_age_ms: int | None = Field(default=None, alias="maxAgeMs", ge=0)
    max_events: int | None = Field(default=None, alias="maxEvents", ge=1)


EPOCH = datetime(1970, 1, 1, tzinfo=timezone.utc)


def _micros(at: datetime) -> int:
    return (at - EPOCH) // timedelta(microseconds=1)


class _Snapshot(BaseModel):
    # PostgreSQL visibility for top-level xids: below xmax and not in progress.
    at: PositiveInt
    xmax: PositiveInt = Field(le=2**63 - 1)
    active: list[PositiveInt] = Field(max_length=2048)

    def not_visible(self):
        xid = AgentInbox.wake_xid
        return or_(xid >= self.xmax, xid.in_(self.active)) if self.active else xid >= self.xmax


class _Cursor(BaseModel):
    before: _Snapshot
    # A multi-page poll keeps both ends fixed. Commits during paging belong to the next poll.
    through: _Snapshot | None = None
    last: tuple[NonNegativeInt, str] = (0, "")

    def encode(self) -> str:
        return base64.urlsafe_b64encode(self.model_dump_json().encode()).decode().rstrip("=")

    @classmethod
    def decode(cls, raw: str) -> _Cursor | None:
        if len(raw) > 131072:
            return None
        try:
            c = cls.model_validate_json(base64.b64decode(raw + "=" * (-len(raw) % 4), altchars=b"-_", validate=True), strict=True)
            if c.last[0] >= 2**63 or len(c.last[1]) > 40 or "\x00" in c.last[1]:
                return None
            if any(x >= s.xmax for s in (c.before, c.through) if s for x in s.active):
                return None
            return c
        except ValueError:
            return None


def _snapshot(now: datetime) -> _Snapshot | None:
    # The snapshot is cluster-wide. Take it once, before reading any personal or shared inbox.
    with session_scope() as db:
        _, xmax, running = db.scalar(text("SELECT pg_current_snapshot()::text")).split(":")
    active = [int(x) for x in running.split(",") if x]
    if len(active) > 2048:
        return None  # Signal a full inbox sync instead of producing an unbounded cursor.
    return _Snapshot(at=_micros(now), xmax=int(xmax), active=active)


def _rows(db, p: Principal, cursor: _Cursor, oldest: datetime, limit: int):
    from .agents import accepting
    from .work import owner_gate

    assert cursor.through is not None
    q = (select(AgentInbox, WorkItem).join(Conversation, Conversation.id == AgentInbox.conversation_id)
         .outerjoin(WorkItem, WorkItem.id == AgentInbox.resource_id)
         .where(AgentInbox.token_id == p.token_id, AgentInbox.seen_version < AgentInbox.wake_version,
                AgentInbox.wake_at >= oldest, cursor.before.not_visible(), ~cursor.through.not_visible(),
                tuple_(AgentInbox.wake_xid, AgentInbox.id) > cursor.last,
                Conversation.deleted_at.is_(None), Conversation.archived_at.is_(None),
                or_(AgentInbox.kind != "mention", AgentInbox.wake_message_id.in_(select(Message.id))),
                or_(AgentInbox.kind.notin_(("work", "dependency")), WorkItem.executor_token_id == p.token_id),
                or_(AgentInbox.kind != "work", WorkItem.status == "pending"),
                or_(AgentInbox.kind != "request", WorkItem.created_by["token_id"].astext == p.token_id)))
    if p.conversation_ids is not None:
        q = q.where(AgentInbox.conversation_id.in_(p.conversation_ids))
    takes_work = "execute_work" in p.permissions and accepting(db, p)
    out = []
    for row, w in db.execute(q.order_by(AgentInbox.wake_xid, AgentInbox.id).limit(limit)):
        data = None
        # A held or paused assignment is skipped, not postponed: agreeing to it stamps the entry again.
        if row.kind != "work" or (takes_work and not owner_gate(w)):
            data = {"kind": row.kind, "space_id": p.space_id, "conversation_id": row.conversation_id,
                    "work_item_id": w.id if w else None, "message_id": row.wake_message_id,
                    "inbox_id": row.id, "version": row.wake_version}
        out.append((row.wake_xid, row.id, row.wake_at, data))
    return out


def _collect(p: Principal, space_id: int | None, cursor: _Cursor, oldest: datetime, limit: int):
    ctx = get_current_tenant()
    if p.space_id is not None or space_id is None:
        with session_scope() as db:
            rows = _rows(db, p, cursor, oldest, limit)
    else:
        rows = []
    if p.space_id is None and ctx is not None and ctx.space_id is None:
        from ..security.auth import token_principal_by_id
        for b in agent_access.bindings(p, space_id=space_id):
            if b["archived"]:
                continue
            with space_activity(b["space_id"]) as active:
                if not active:
                    continue
                with space_context(b["space_id"], b["schema"]), session_scope() as db:
                    pp = token_principal_by_id(db, b["token_id"])
                    if pp is not None and "read" in pp.permissions:
                        rows += _rows(db, pp, cursor, oldest, limit)
    return sorted(rows, key=lambda r: r[:2])


def poll(p: Principal, params: PollParams, workspace: str | None = None) -> dict[str, Any]:
    if params.name != NAME:
        raise MCPError(NOT_FOUND, f"unknown event type; available: {NAME}")
    args = params.arguments or {}
    space_id = args.get("space_id")
    if set(args) - {"space_id"} or (space_id is not None and (type(space_id) is not int or space_id < 1)):
        raise MCPError(INVALID_PARAMS, "arguments accept only space_id, a positive project ID")
    if workspace and workspace != "personal":  # the same restriction the runner header puts on tool calls
        bound = workspace.removeprefix("space_")
        if space_id is not None and str(space_id) != bound or not bound.isdigit():
            raise MCPError(FORBIDDEN, "this connection is bound to another workspace")
        space_id = int(bound)
    if space_id is not None and (space_id != p.space_id if p.space_id is not None
                                 else not agent_access.bindings(p, space_id=space_id)):
        raise MCPError(FORBIDDEN, "project access is unavailable")
    now = clock.now()
    current = _snapshot(now)
    fresh = {"resultType": "complete", "events": [], "cursor": _Cursor(before=current).encode() if current else "",
             "truncated": current is None, "hasMore": False, "nextPollMs": POLL_MS}
    if current is None or params.cursor is None:
        return fresh
    cursor = _Cursor.decode(params.cursor)
    age = min(KEEP // timedelta(milliseconds=1), params.max_age_ms) if params.max_age_ms is not None else None
    oldest = now - (KEEP if age is None else timedelta(milliseconds=age))
    if cursor is None or cursor.before.at > current.at or cursor.before.xmax > current.xmax:
        return {**fresh, "truncated": True}
    if cursor.through is None:
        cursor.through = current
    elif not (cursor.before.xmax <= cursor.through.xmax <= current.xmax
              and cursor.before.at <= cursor.through.at <= current.at):
        return {**fresh, "truncated": True}
    limit = min(params.max_events or MAX_EVENTS, MAX_EVENTS)
    rows = _collect(p, space_id, cursor, oldest, limit + 1)
    more, rows = len(rows) > limit, rows[:limit]
    next_cursor = _Cursor(before=cursor.through)
    if more:
        cursor.last = rows[-1][:2]
        next_cursor = cursor
    # A short maxAgeMs still delivers changes inside that window. Flag the omitted interval.
    return {**fresh, "hasMore": more, "truncated": cursor.before.at < _micros(oldest),
            "cursor": next_cursor.encode(),
            "events": [{"eventId": f"{rid}:{data['version']}", "name": NAME, "timestamp": iso(at), "data": data}
                       for _, rid, at, data in rows if data is not None]}


def _caller(ctx) -> tuple[Principal, str | None]:  # noqa: ANN001
    req = ctx.request
    p = (getattr(req, "scope", {}) or {}).get("state", {}).get("cv_principal")
    if not isinstance(p, Principal) or p.kind != "token":
        raise MCPError(FORBIDDEN, "an agent connection is required")
    if "read" not in p.permissions and not agent_access.bindings(p):
        raise MCPError(FORBIDDEN, "this token does not have the 'read' permission")
    return p, req.headers.get("X-Convault-Workspace")


class Events(Extension):
    identifier = IDENTIFIER

    def methods(self):
        async def list_events(ctx, params: ListParams):  # noqa: ANN001
            return {"resultType": "complete", "events": [EVENT]}

        async def poll_events(ctx, params: PollParams):  # noqa: ANN001
            def go():
                p, workspace = _caller(ctx)
                return poll(p, params, workspace)
            return await anyio.to_thread.run_sync(go)

        return (MethodBinding("events/list", ListParams, list_events, VERSIONS),
                MethodBinding("events/poll", PollParams, poll_events, VERSIONS))
