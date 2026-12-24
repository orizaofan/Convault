"""Interactive boards. The single ASGI worker relays ephemeral presence in memory.
Committed state is always recoverable from the tenant database, including after restarts.
"""
from __future__ import annotations

import asyncio
import json
import secrets
from contextlib import nullcontext
from dataclasses import dataclass, field
from typing import Any

from anyio import CancelScope
from fastapi import APIRouter, HTTPException, WebSocket, WebSocketDisconnect
from fastapi.concurrency import run_in_threadpool
from pydantic import ValidationError

from ..db import session_scope, space_activity, tenant_context
from ..models import Space
from ..security import constant_time_eq
from ..security.auth import _session_raw, check_same_origin, csrf_for, session_principal
from ..services.access import visible_conversation
from ..services.boards import Batch, commit_batch, snapshot
from ..services.conversations import NotFound
from ..tenant import resolve_asgi_tenant

router = APIRouter()


class Denied(Exception):
    pass


def encode_frame(data: dict) -> str:
    return json.dumps(data, separators=(",", ":"), ensure_ascii=False)


async def board_db(ws: WebSocket, func, *args):
    # Wait before taking a worker thread or checking out a connection.
    async with ws.app.state.board_db_slots:
        return await run_in_threadpool(func, *args)


@dataclass(eq=False)
class Peer:
    name: str
    writable: bool
    key: str = field(default_factory=lambda: secrets.token_hex(8))
    out: asyncio.Queue[str | None] = field(default_factory=lambda: asyncio.Queue(maxsize=64))

    def push(self, data: dict | str, transient: bool = False):
        if transient and self.out.qsize() > 4:
            return
        if self.out.full():
            # A slow tab must reconnect and catch up instead of silently missing a commit.
            while not self.out.empty():
                self.out.get_nowait()
            self.out.put_nowait(None)
        else:
            self.out.put_nowait(data if isinstance(data, str) else encode_frame(data))


@dataclass
class Room:
    lock: asyncio.Lock = field(default_factory=asyncio.Lock)
    peers: set[Peer] = field(default_factory=set)
    joining: int = 0

    def broadcast(self, data: dict, skip: Peer | None = None, transient: bool = False):
        # Serialize each stroke once on the shared event loop, independent of
        # the number of viewers. Solo drawing has no preview recipients.
        if not self.peers or (len(self.peers) == 1 and skip in self.peers):
            return
        frame = encode_frame(data)
        for peer in self.peers:
            if peer is not skip:
                peer.push(frame, transient)

    def roster(self):
        self.broadcast({"type": "people", "people": {p.key: p.name for p in self.peers}})


def transaction(ws: WebSocket, cid: str, after: int | None = None, batch: Batch | None = None):
    """Recheck a live browser session for every write. No pooled connection stays with a socket."""
    ctx = ws.state.board_tenant
    guard = space_activity(ctx.space_id) if ctx.is_space else nullcontext(True)
    with guard as active:
        if not active:
            raise Denied
        with tenant_context(ctx.user_id, ctx.schema, space_id=ctx.space_id, actor_user_id=ctx.actor_user_id), session_scope() as db:
            p = session_principal(ws, db)
            if not p or p.user_id is None:
                raise Denied
            conv = visible_conversation(db, p, cid, lock=batch is not None)
            writable = p.space_role != "viewer" and not conv.archived_at
            if ctx.is_space and db.get(Space, ctx.space_id).archived_at:
                writable = False
            if batch is not None and writable:
                return commit_batch(db, cid, p.user_id, batch)
            if batch is not None:
                return None
            return p, writable, snapshot(db, cid, after) if after is not None else []


def point_ok(point: Any) -> bool:
    return (isinstance(point, list) and len(point) == 2 and
            all(type(n) in (int, float) and abs(n) <= 10000000 for n in point))


async def watch_access(ws: WebSocket, cid: str, peer: Peer, events: asyncio.Queue):
    """Use the normal membership kick, plus periodic expiry and role checks."""
    loop = asyncio.get_running_loop()
    deadline = loop.time() + 8
    while True:
        try:
            event = await asyncio.wait_for(events.get(), max(0, deadline - loop.time()))
            if not event:
                raise Denied
            info = json.loads(event)
            if info.get("kind") != "conversation" or info.get("conversation_id") != cid:
                continue
        except asyncio.TimeoutError:
            pass
        _, writable, _ = await board_db(ws, transaction, ws, cid)
        peer.writable = writable
        peer.push({"type": "access", "writable": writable})
        deadline = loop.time() + 8


async def write_frames(ws: WebSocket, peer: Peer):
    while True:
        frame = await peer.out.get()
        if frame is None:
            await ws.close(code=1013)
            return
        await ws.send_text(frame)


async def read_frames(ws: WebSocket, cid: str, room: Room, peer: Peer):
    last_move = last_outline = float("-inf")
    while True:
        raw = await ws.receive_text()
        if len(raw) > 2_000_000:
            await ws.close(code=1009)
            return
        msg = json.loads(raw)
        if not isinstance(msg, dict):
            raise ValueError
        if msg.get("type") == "preview":
            now = asyncio.get_running_loop().time()
            if not peer.writable or now - last_outline < 0.028 or len(raw) > 8192:
                continue
            point = msg.get("point")
            path = msg.get("path", [])
            # Cursor and stroke frames can arrive in one network read. Allow the
            # first outline through, then throttle both until the next interval.
            if (not path or msg.get("down") is not True) and now - last_move < 0.028:
                continue
            if point_ok(point) and isinstance(path, list) and len(path) <= 100 and all(map(point_ok, path)):
                last_move = now
                if path:
                    last_outline = now
                room.broadcast({"type": "preview", "peer": peer.key, "point": point,
                                "path": path, "down": msg.get("down") is True}, skip=peer, transient=True)
        elif msg.get("type") == "commit":
            try:
                batch = Batch.model_validate(msg)
            except ValidationError:
                peer.push({"type": "invalid"})
                continue
            async with room.lock:
                # The database thread can still commit after the socket closes.
                # Finish publishing that commit before releasing the room lock.
                write = asyncio.create_task(board_db(ws, transaction, ws, cid, None, batch))
                cancelled = False
                try:
                    result = await asyncio.shield(write)
                except asyncio.CancelledError:
                    cancelled = True
                    with CancelScope(shield=True):
                        result = await write
                if result is None:
                    if cancelled:
                        return
                    peer.writable = False
                    peer.push({"type": "access", "writable": False})
                    continue
                receipts, changes = result
                if changes:
                    room.broadcast({"type": "changes", "changes": changes, "peer": peer.key}, skip=peer)
                if cancelled:
                    return
                peer.push({"type": "ack", "receipts": receipts, "changes": changes})
        else:
            raise ValueError


@router.websocket("/api/conversations/{cid}/board/live")
async def live_board(ws: WebSocket, cid: str):
    await ws.accept()
    try:
        if not ws.headers.get("origin"):
            raise Denied
        check_same_origin(ws)
        ctx = await board_db(ws, resolve_asgi_tenant, ws.scope, ws.app.state.settings)
        if ctx is None:
            raise Denied
        ws.state.board_tenant = ctx
        hello = await asyncio.wait_for(ws.receive_json(), 10)
        raw = _session_raw(ws)
        if not raw or not isinstance(hello, dict) or not constant_time_eq(csrf_for(raw), str(hello.get("csrf", ""))):
            raise Denied
        after = hello.get("after", 0)
        if type(after) is not int or not 0 <= after < 2**53:
            raise ValueError
        await participate(ws, cid, ctx, after, hello.get("user"))
    except (Denied, HTTPException, NotFound):
        await ws.close(code=4403)
    except (ValueError, TypeError, asyncio.TimeoutError, RecursionError):
        await ws.close(code=4400)
    except (WebSocketDisconnect, OSError):
        pass


async def participate(ws: WebSocket, cid: str, ctx: Any, after: int, user: int):
    rooms = ws.app.state.board_rooms
    key = (ctx.schema, cid)
    room = rooms.setdefault(key, Room())
    room.joining += 1
    peer = events = None
    hub = ws.app.state.events
    tasks = []
    try:
        async with room.lock:
            p, writable, changes = await board_db(ws, transaction, ws, cid, after)
            if p.user_id != user:
                raise Denied
            events = hub.subscribe(user, asyncio.get_running_loop(), space_id=ctx.space_id)
            peer = Peer(p.username, writable)
            peer.push({"type": "ready", "peer": peer.key, "writable": writable, "changes": changes})
            room.peers.add(peer)
            room.roster()
        tasks = [asyncio.create_task(coro) for coro in (
            watch_access(ws, cid, peer, events), write_frames(ws, peer), read_frames(ws, cid, room, peer)
        )]
        done, _ = await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED)
        for task in done:
            task.result()
    finally:
        if peer:
            room.peers.discard(peer)
            room.roster()
        if events is not None:
            hub.unsubscribe(user, events, space_id=ctx.space_id)
        for task in tasks:
            task.cancel()
        with CancelScope(shield=True):
            await asyncio.gather(*tasks, return_exceptions=True)
        room.joining -= 1
        if not room.joining:
            rooms.pop(key, None)
