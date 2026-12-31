"""Explicit, same-conversation dependencies. Never dispatches or accepts work."""
import hashlib
import json

from sqlalchemy import select, text

from .. import clock
from ..events import publish_event
from ..models import Message, WorkItem, WorkLink, WorkRun
from ..security.permissions import PermissionDenied
from .conversations import Invalid, NotFound


def fingerprint(message):
    if message is None:
        return None
    return hashlib.sha256(json.dumps([message.text_revision, message.text,
        sorted(a.id for a in message.attachments)], ensure_ascii=False).encode()).hexdigest()


def pending_sources(db, ids):
    """Later formal inputs invalidate the delivery even if its message is unchanged."""
    if not ids:
        return set()
    from .work import INPUT_KINDS
    return set(db.scalars(select(WorkItem.id)
        .join(WorkRun, WorkRun.result_message_id == WorkItem.latest_result_message_id)
        .join(Message, Message.work_item_id == WorkItem.id)
        .where(WorkItem.id.in_(ids), WorkRun.work_item_id == WorkItem.id,
               Message.seq > WorkRun.inputs_through_seq, Message.work['kind'].astext.in_(INPUT_KINDS))))


def describe(db, w):
    out = []
    links = list(db.scalars(select(WorkLink).where(WorkLink.work_item_id == w.id).order_by(WorkLink.created_at, WorkLink.id)))
    pending = pending_sources(db, [link.source_work_item_id for link in links])
    for link in links:
        source = db.get(WorkItem, link.source_work_item_id)
        result = db.get(Message, link.source_result_id) if link.source_result_id else None
        stale = link.kind == "review" and (source.latest_result_message_id != link.source_result_id
                                           or fingerprint(result) != link.source_result_digest)
        blocked = (source.status != "completed" or source.id in pending or not source.latest_result_message_id
                   or (link.kind == "review" and (result is None or stale)))
        out.append({"id": link.id, "kind": link.kind, "source_work_item_id": source.id,
                    "title": source.title, "source_status": source.status,
                    "source_result_id": link.source_result_id, "source_result_seq": result.seq if result else None,
                    "current_result_id": source.latest_result_message_id, "stale": stale, "blocked": blocked})
    return out


def problem(db, w):
    blocked = [r for r in describe(db, w) if r["blocked"]]
    if blocked:
        return "Waiting for task dependencies or an updated review basis: " + ", ".join(r["title"] for r in blocked)
    return None


def snapshot(db, w):
    return [{**r, "result_digest": fingerprint(db.get(Message, r["source_result_id"] or r["current_result_id"]))
             if r["source_result_id"] or r["current_result_id"] else None}
            for r in describe(db, w)]


def run_basis(db, run):
    out = []
    pending = pending_sources(db, [e["source_work_item_id"] for e in run.dependency_basis or []])
    for entry in run.dependency_basis or []:
        source = db.get(WorkItem, entry["source_work_item_id"])
        mid = entry["source_result_id"] or entry["current_result_id"]
        result = db.get(Message, mid) if mid else None
        out.append({**entry, "stale": source is None or source.status != "completed"
                    or source.id in pending or not result or source.latest_result_message_id != mid
                    or fingerprint(result) != entry.get("result_digest")})
    return out


def change(db, p, wid, *, source_id=None, kind=None, result_id=None, remove_id=None):
    from .work import _readable_item
    if p.kind != "user":
        raise PermissionDenied("only the workspace user can manage task relationships")
    w = _readable_item(db, p, wid)
    w = db.get(WorkItem, w.id, with_for_update=True, populate_existing=True)
    if w.collaboration:
        raise Invalid("请在协作面板调整汇总范围 / use the collaboration panel to change synthesis sources")
    if w.status not in ("pending", "cancelled", "failed", "completed"):
        raise Invalid("请等待当前执行结束再修改关联 / finish the current attempt before changing relationships")
    # Serialize graph edits in this tenant+conversation, including edits to different targets.
    db.execute(text("SELECT pg_advisory_xact_lock(hashtextextended(current_schema() || :key, 0))"),
               {"key": ":work-links:" + w.conversation_id})
    if remove_id:
        link = db.get(WorkLink, remove_id)
        if link is None or link.work_item_id != w.id:
            raise NotFound("relationship not found")
        db.delete(link)
    else:
        if kind not in ("depends_on", "review") or source_id == w.id:
            raise Invalid("invalid task relationship")
        source = _readable_item(db, p, source_id)
        if source.conversation_id != w.conversation_id:
            raise Invalid("关联任务须在同一会话 / related tasks must be in the same conversation")
        graph = {}
        for target, src in db.execute(select(WorkLink.work_item_id, WorkLink.source_work_item_id)
                                     .join(WorkItem, WorkItem.id == WorkLink.work_item_id)
                                     .where(WorkItem.conversation_id == w.conversation_id)):
            graph.setdefault(target, []).append(src)
        seen, todo = set(), [source.id]
        while todo:
            node = todo.pop()
            if node == w.id:
                raise Invalid("任务依赖不能成环 / task dependencies cannot form a cycle")
            if node not in seen:
                seen.add(node)
                todo.extend(graph.get(node, []))
        result = db.get(Message, result_id) if result_id else None
        if kind == "review" and (not result or result.work_item_id != source.id or source.latest_result_message_id != result.id):
            raise Invalid("请刷新并选择最新结果作为评审依据 / choose the current result as review basis")
        link = db.scalar(select(WorkLink).where(WorkLink.work_item_id == w.id,
                         WorkLink.source_work_item_id == source.id, WorkLink.kind == kind))
        if link is None:
            link = WorkLink(work_item_id=w.id, source_work_item_id=source.id, kind=kind)
            db.add(link)
        link.source_result_id = result.id if kind == "review" else None
        link.source_result_digest = fingerprint(result) if kind == "review" else None
    w.updated_at = clock.now()
    db.flush()
    publish_event(db, "work", w.conversation_id, work_item_id=w.id, action="linked")
    return {"items": describe(db, w)}
