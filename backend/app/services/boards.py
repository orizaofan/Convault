"""Versioned Excalidraw objects. One transaction per bounded group of local operations."""
from __future__ import annotations

from typing import Annotated, Any
from pydantic import BaseModel, Field, model_validator
from sqlalchemy import select
from sqlalchemy.orm import Session

from ..models import BoardCommit, BoardElement

Id = Annotated[str, Field(pattern=r"^[a-zA-Z0-9_-]{1,80}$")]
SHAPES = {"rectangle", "ellipse", "diamond", "arrow", "line", "freedraw", "text"}


class Change(BaseModel):
    id: Id
    base: Id | None
    value: dict[str, Any] | None

    @model_validator(mode="after")
    def drawing_only(self):
        v = self.value
        if v is None:
            if self.base is None:
                raise ValueError("cannot delete a missing object")
            return self
        if v.get("id") != self.id or v.get("type") not in SHAPES or v.get("isDeleted"):
            raise ValueError("unsupported object")
        for key in ("link", "customData", "fileId"):
            v.pop(key, None)
        for key in ("x", "y", "width", "height", "angle"):
            if type(v.get(key)) not in (int, float) or not abs(v[key]) <= 10000000:
                raise ValueError("invalid geometry")
        if v["type"] == "text" and not isinstance(v.get("text"), str):
            raise ValueError("invalid text")
        if v["type"] in ("arrow", "line", "freedraw"):
            points = v.get("points")
            if not isinstance(points, list) or not points or not all(
                isinstance(p, list) and len(p) == 2 and all(type(n) in (float, int) and abs(n) <= 10000000 for n in p)
                for p in points
            ):
                raise ValueError("invalid points")
        return self


class Operation(BaseModel):
    id: Id
    changes: list[Change] = Field(min_length=1, max_length=2000)


class Batch(BaseModel):
    ops: list[Operation] = Field(min_length=1, max_length=32)


def snapshot(db: Session, cid: str, after: int = 0) -> list[dict]:
    # Materialize only the most recent value of every changed object. Deletions also
    # carry revisions, so an offline edit cannot accidentally resurrect a removed box.
    rows = db.scalars(select(BoardElement).where(
        BoardElement.conversation_id == cid, BoardElement.seq > after,
    ).order_by(BoardElement.seq, BoardElement.element_id))
    return [dict(id=r.element_id, rev=r.revision, seq=r.seq, value=r.value) for r in rows]


def commit_batch(db: Session, cid: str, uid: int, batch: Batch) -> tuple[list[dict], list[dict]]:
    """Caller holds the conversation row lock. Conflicts are atomic per operation, not per batch."""
    seq = db.scalar(select(BoardCommit.seq).where(BoardCommit.conversation_id == cid)
                    .order_by(BoardCommit.seq.desc()).limit(1)) or 0
    known = {r.op_id: r for r in db.scalars(select(BoardCommit).where(
        BoardCommit.conversation_id == cid, BoardCommit.op_id.in_([op.id for op in batch.ops])))}
    ids = {c.id for op in batch.ops for c in op.changes}
    current = {r.element_id: r for r in db.scalars(select(BoardElement).where(
        BoardElement.conversation_id == cid, BoardElement.element_id.in_(ids)))}
    receipts, updates = [], []
    for op in batch.ops:
        prior = known.get(op.id)
        if prior is not None:
            receipts.append(dict(id=op.id, seq=prior.seq if prior.author_id == uid else None))
            continue
        if len({c.id for c in op.changes}) != len(op.changes) or any(
            (current[c.id].revision if c.id in current else None) != c.base for c in op.changes
        ):
            receipts.append(dict(id=op.id, seq=None))
            continue
        seq += 1
        known[op.id] = BoardCommit(conversation_id=cid, seq=seq, op_id=op.id, author_id=uid)
        db.add(known[op.id])
        for c in op.changes:
            if c.id not in current:
                current[c.id] = BoardElement(conversation_id=cid, element_id=c.id)
                db.add(current[c.id])
            row = current[c.id]
            row.revision, row.value, row.seq = op.id, c.value, seq
            updates.append(dict(id=c.id, rev=op.id, value=c.value, seq=seq))
        receipts.append(dict(id=op.id, seq=seq))
    return receipts, updates


class BoardSnapshot(BaseModel):
    version: int = Field(gt=0, lt=2**53, strict=True)
    revisions: dict[Id, Id] = Field(min_length=1, max_length=256)

    def reference(self, db: Session, cid: str) -> dict:
        """Check under the message's conversation lock, also held by commit_batch.

        An unrelated stroke need not invalidate a preview. Never read geometry on
        the chat path or store client-supplied URLs or cross-conversation links.
        """
        from .conversations import Invalid

        rows = db.execute(select(BoardElement.element_id, BoardElement.revision).where(
            BoardElement.conversation_id == cid, BoardElement.element_id.in_(self.revisions),
            BoardElement.seq <= self.version, BoardElement.value.is_not(None)))
        if (dict(rows.all()) != self.revisions or
                db.get(BoardCommit, (cid, self.version)) is None):
            raise Invalid('选区已变化，请重新预览 / Selection changed. Preview again.')
        return {'version': self.version, 'ids': list(self.revisions)}
