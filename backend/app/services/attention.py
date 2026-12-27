"""Coalesced, versioned attention. Reading never claims work or marks events read."""
from sqlalchemy import select, or_, text
from sqlalchemy.dialects.postgresql import insert

from .. import clock
from ..models import AgentFollow, AgentInbox, ApiToken, Conversation, Message, WorkItem, WorkLink, new_id
from ..security import token_reaches, token_permissions
from ..security.permissions import PermissionDenied
from .conversations import Invalid, iso, text_preview


MAX_AGENT_WAKE_HOPS = 4


def author_token(message):
    # Imported/IM sender metadata is not an authenticated bot identity.
    return message.created_by_token_id or ((message.sender or {}).get("token_id") if message.source_kind == "agent" else None)


def _agent_chat_streak(db, cid):
    """Consecutive non-work agent messages at the tail of `cid` since the last human message."""
    recent = list(
        db.scalars(
            select(Message)
            .where(Message.conversation_id == cid, Message.work_item_id.is_(None))
            .order_by(Message.seq.desc())
            .limit(MAX_AGENT_WAKE_HOPS + 1)
        )
    )
    streak = 0
    for msg in recent:
        if author_token(msg):
            streak += 1
        else:
            break
    return streak


def notify(db, tid, cid, kind, resource_id, message_id=None, *, wake=True, event=None):
    """File an inbox entry. True when a wake-up was also queued. `event`: clients polling MCP events see it
    (by default whatever wakes; assigned work has its own webhook event, so it passes wake=False, event=True)."""
    tok = db.get(ApiToken, tid) if tid else None
    if tok is None or "read" not in token_permissions(db, tok) or not token_reaches(db, tok, cid):
        return False
    now = clock.now()
    changes = {"version": AgentInbox.version + 1, "message_id": message_id, "updated_at": now}
    worth = {}
    should_signal = wake if event is None else event
    if should_signal:
        # Top-level full transaction ID, including the epoch. Never use a subtransaction's xmin.
        worth = {"wake_at": now, "wake_message_id": message_id,
                 "wake_xid": text("pg_current_xact_id()::text::bigint"), "wake_version": 1}
        changes.update({**worth, "wake_version": AgentInbox.version + 1})
    stmt = insert(AgentInbox).values(id=new_id("inbox"), token_id=tid, conversation_id=cid, kind=kind,
           resource_id=resource_id, message_id=message_id, version=1, seen_version=0, updated_at=now, **worth)
    db.execute(stmt.on_conflict_do_update(index_elements=["token_id", "kind", "resource_id"], set_=changes))
    if wake:
        from .webhooks import enqueue_wake
        return enqueue_wake(db, tid, "attention", conversation_id=cid, message_id=message_id,
                     work_item_id=resource_id if kind in ("work", "dependency", "request") else None)
    return False


def observe(db, kind, cid, extra):
    if not cid:
        return
    action = extra.get("action")
    if kind == "message" and action == "deleted" and extra.get("work_item_id"):
        for dependent in db.scalars(select(WorkItem).join(WorkLink, WorkLink.work_item_id == WorkItem.id)
                                    .where(WorkLink.source_work_item_id == extra["work_item_id"]).distinct()):
            notify(db, dependent.executor_token_id, dependent.conversation_id, "dependency", dependent.id)
    if kind == "message" and action in ("posted", "edited"):
        m = db.scalar(select(Message).where(Message.conversation_id == cid, Message.seq == extra.get("seq")))
        if m is None:
            return
        if m.work_item_id:
            if action == "edited":
                for dependent in db.scalars(select(WorkItem).join(WorkLink, WorkLink.work_item_id == WorkItem.id)
                                            .where(WorkLink.source_work_item_id == m.work_item_id).distinct()):
                    notify(db, dependent.executor_token_id, cid, "dependency", dependent.id, m.id)
            return
        author = extra.get("actor_token_id") or author_token(m)
        if author and action == "posted":
            db.execute(insert(AgentFollow).values(token_id=author, conversation_id=cid, enabled=True)
                       .on_conflict_do_nothing())
        targets = set(db.scalars(select(AgentFollow.token_id).where(AgentFollow.conversation_id == cid, AgentFollow.enabled.is_(True))))
        if m.reply_to_message_id:
            parent = db.get(Message, m.reply_to_message_id)
            if parent:
                targets.add(author_token(parent))
        if action == "posted":
            targets.difference_update(m.mention_token_ids or [])  # one notice for a follow plus an explicit mention
        # Human posts wake following agents; unmentioned agent chatter updates inbox without chain-waking peers.
        should_wake = (author is None) and not extra.get("suppress_wake")
        for tid in sorted(t for t in targets if t and t != author):
            notify(db, tid, cid, "conversation", cid, m.id, wake=should_wake)
    if kind == "work":
        w = db.get(WorkItem, extra.get("work_item_id")) if extra.get("work_item_id") else None
        if not w:
            return
        if action in ("created", "continued", "follow_up", "answer", "decision", "cancelled", "linked"):
            notify(db, w.executor_token_id, cid, "work", w.id, wake=False, event=True)
        from .work_requests import tell_requester
        tell_requester(db, w, action)
        if action in ("completed", "continued", "cancelled", "failed"):
            for dependent in db.scalars(select(WorkItem).join(WorkLink, WorkLink.work_item_id == WorkItem.id)
                                        .where(WorkLink.source_work_item_id == w.id).distinct()):
                # Pending synthesis gets work_assigned when its last dependency delivers.
                # Keep the inbox entry but don't start a model for each partial result.
                pending_summary = (dependent.status == "pending"
                                   and w.id in (dependent.collaboration or {}).get("branch_ids", []))
                defer = pending_summary and (action == "completed" or extra.get("returned_by") == dependent.id)
                notify(db, dependent.executor_token_id, dependent.conversation_id, "dependency",
                       dependent.id, w.latest_result_message_id, wake=not defer)


def mention(db, cid, message_id, token_ids, *, author=None):
    """Notify the named agents. Returns what happened to each, for the sender's receipt."""
    ids = sorted(set(token_ids or []))
    if len(ids) > 20:
        raise Invalid("最多点名 20 个智能体 / at most 20 agents")
    should_wake = author is None or _agent_chat_streak(db, cid) <= MAX_AGENT_WAKE_HOPS
    report = []
    for tid in ids:
        tok = db.get(ApiToken, tid)
        if tok is None or "read" not in token_permissions(db, tok) or not token_reaches(db, tok, cid):
            raise Invalid("被点名的智能体无法访问此会话 / mentioned agent cannot access this conversation")
        if tid != author:
            queued = notify(db, tid, cid, "mention", message_id, message_id, wake=should_wake)
            report.append({"token_id": tid, "name": tok.name, "via": "mention",
                           "wake": "queued" if queued else "not_configured" if should_wake else "paused"})
    return report


def reply_receipt(db, message, author):
    """The agent whose message was answered. `observe` files its inbox entry. An agent's reply never wakes."""
    parent = db.get(Message, message.reply_to_message_id) if message.reply_to_message_id else None
    tid = author_token(parent) if parent is not None else None
    if not tid or tid == author or tid in (message.mention_token_ids or []):
        return []
    tok = db.get(ApiToken, tid)
    if tok is None or "read" not in token_permissions(db, tok) or not token_reaches(db, tok, message.conversation_id):
        return []
    return [{"token_id": tid, "name": tok.name, "via": "reply", "wake": "not_requested"}]


def follow(db, p, cid, enabled):
    from .access import visible_conversation
    p.require("read")
    if p.kind != "token":
        raise PermissionDenied("agent connection required")
    visible_conversation(db, p, cid)
    db.execute(insert(AgentFollow).values(token_id=p.token_id, conversation_id=cid, enabled=enabled)
               .on_conflict_do_update(index_elements=["token_id", "conversation_id"], set_={"enabled": enabled}))
    return {"following": enabled, "conversation_id": cid}


def peers(db, p, cid):
    from .access import visible_conversation
    visible_conversation(db, p, cid)
    from .agent_cards import attach
    from .agent_identity import identities
    from .capacity import executor_presence
    from .webhooks import can_wake
    now = clock.now()
    tokens = [t for t in db.scalars(select(ApiToken).order_by(ApiToken.name))
              if "read" in token_permissions(db, t) and token_reaches(db, t, cid)]
    who = identities(db, [t.id for t in tokens])
    return {"items": attach(db, [{"token_id": t.id, **who.get(t.id, {"name": t.name}), "you": t.id == p.token_id,
                                  "presence": executor_presence(db, t, now), "last_seen_at": iso(t.last_used_at),
                                  "can_wake": can_wake(db, t, "attention")} for t in tokens])}


def _sender(m, who):
    """Who wrote it, enough to decide whether to open it. Names an agent chose for itself stay out."""
    tid = author_token(m)
    if tid:
        return {"kind": "agent", "token_id": tid, **who.get(tid, {"name": (m.sender or {}).get("token_name")})}
    if m.source_kind == "im":
        s = m.sender or {}
        return {"kind": "im", "name": s.get("display_name") or s.get("username") or m.provider}
    return {"kind": "user" if m.source_kind == "web" else m.source_kind, "name": m.author_name}


def inbox(db, p, limit=50):
    p.require("read")
    if p.kind != "token":
        raise PermissionDenied("agent connection required")
    q = select(AgentInbox).join(Conversation).where(AgentInbox.token_id == p.token_id,
         AgentInbox.seen_version < AgentInbox.version, Conversation.deleted_at.is_(None),
         or_(AgentInbox.kind != "mention", AgentInbox.message_id.in_(select(Message.id))),
         or_(AgentInbox.kind.notin_(("work", "dependency")), AgentInbox.resource_id.in_(
             select(WorkItem.id).where(WorkItem.executor_token_id == p.token_id))),
         or_(AgentInbox.kind != "request", AgentInbox.resource_id.in_(
             select(WorkItem.id).where(WorkItem.created_by["token_id"].astext == p.token_id))))
    if p.conversation_ids is not None:
        q = q.where(AgentInbox.conversation_id.in_(p.conversation_ids))
    limit = max(1, min(limit, 100))
    rows = list(db.scalars(q.order_by(AgentInbox.updated_at, AgentInbox.id).limit(limit + 1)))
    from .agent_identity import identities
    from .collaboration_planning import without_prompt
    from .work_requests import state
    messages = {m.id: m for m in db.scalars(select(Message).where(
        Message.id.in_([r.message_id for r in rows[:limit] if r.message_id])))}
    who = identities(db, [author_token(m) for m in messages.values()])
    items = []
    for row in rows[:limit]:
        m = messages.get(row.message_id)
        if row.kind == "mention" and m is None:
            continue
        w = db.get(WorkItem, row.resource_id) if row.kind in ("work", "dependency", "request") else None
        if row.kind in ("work", "dependency") and (w is None or w.executor_token_id != p.token_id):
            continue
        c = db.get(Conversation, row.conversation_id)
        items.append({"id": row.id, "version": row.version, "kind": row.kind, "conversation_id": c.id,
                      "conversation_title": c.title, "work_item_id": w.id if w else None,
                      "title": w.title if w else c.title, "message_id": m.id if m else None,
                      "seq": m.seq if m else None, "updated_at": iso(row.updated_at),
                      **({"request_state": state(w), **({"reason": w.waiting["reason"]}
                          if state(w) == "declined" and w.waiting.get("reason") else {})}
                         if row.kind == "request" else {}),
                      **({"from": _sender(m, who), "excerpt": text_preview(without_prompt(m.text) if m.work else m.text),
                          "attachment_count": len(m.attachments), "reply_to_message_id": m.reply_to_message_id}
                         if m else {})})
    return {"items": items, "has_more": len(rows) > limit}


def acknowledge(db, p, entries):
    p.require("read")
    if p.kind != "token" or len(entries) > 100:
        raise Invalid("at most 100 entries from this agent's inbox")
    for entry in entries:
        version = entry.get("version")
        if type(version) is not int or version < 1:
            raise Invalid("version must be a positive integer")
        row = db.get(AgentInbox, entry.get("id"), with_for_update=True)
        if row is None or row.token_id != p.token_id or not p.allows(row.conversation_id):
            raise Invalid("inbox entry not found")
        if version > row.version:
            raise Invalid("cannot acknowledge a future version")
        row.seen_version = max(row.seen_version, version)
    return {"ok": True}
