"""Direct organizing: archive / unarchive, titles, descriptions and indexing when the user asks.

Scheduled maintenance (services/steward.py) follows its policy: a due pass, cooling thresholds. A
direct request does not need either. It is performed at once by a token that holds the authority
for that conversation and action, checked by the server on every item:

  * a token with the `organize` permission, for conversations in its current scope; or
  * the Steward's executor, for actions the user enabled in the assignment and conversations in the
    assignment's scope (and the token's). Archiving and unarchiving through the Steward need the
    `archive` action and are performed only for a request somebody else filed (request_id): the
    Steward does not archive on its own word outside the cooling policy.

What the client says about approval ("the user agreed") is recorded as the request's text, never
used as authority. A caller that may not perform an item but can see the conversation and holds
manage_work or organize files it for the Steward instead (outcome "queued", request status
"pending"), provided the Steward could perform it; otherwise the item is refused with the reason.

Every request is a StewardRequest row: who asked (the authenticated token), its self-reported
source, the user's words and one outcome per item. Changes are StewardOperation rows with
request_id and actor, so the 管家 page lists them and the existing undo reverses them. Retrying
with the same idempotency_key returns the stored outcomes without repeating anything.

Archiving hides a conversation from the default list. It does not cancel tasks, delete or move
files, revoke access or store anything: it is unrelated to file transfers (services/transfers.py).
Maintenance never touches activity time, so the sidebar order stays.
"""

from __future__ import annotations

from ..security import token_permissions

from typing import Any

from sqlalchemy import select
from sqlalchemy.orm import Session

from .. import clock
from ..config import Settings
from ..models import ApiToken, Conversation, StewardAssignment, StewardOperation, StewardRequest, WorkItem
from ..security import token_conversation_ids
from ..security.auth import Principal
from ..security.permissions import MANAGE_WORK, ORGANIZE, READ, PermissionDenied
from . import content_index as idx_svc
from . import recorder as rec
from . import steward as stw
from .conversations import Invalid, NotFound, _clean_title, iso

ACTIONS = ("archive", "unarchive", "rename", "describe", "index")
# Assignment action that authorizes the Steward's executor for each direct action.
STEWARD_ACTION = {"archive": "archive", "unarchive": "archive", "rename": "rename", "describe": "describe",
                  "index": "index"}
MAX_ITEMS = 50
DONE = ("done", "unchanged")
NOT_STORAGE = "Archiving only hides the conversation from the default list; it does not store, upload or move files."


def _token(db: Session, p: Principal) -> ApiToken:
    if p.space_id is not None:
        raise PermissionDenied("Shared space agents cannot organize conversations")
    if p.kind != "token":
        raise PermissionDenied("direct organizing is for agent tokens; the web app has its own controls")
    tok = db.scalar(select(ApiToken).where(ApiToken.id == p.token_id).with_for_update(read=True))
    now = clock.now()
    if tok is None or tok.revoked_at is not None or (tok.expires_at and tok.expires_at <= now):
        raise PermissionDenied("this token has been revoked or has expired; nothing was changed")
    if tok.all_conversations or READ not in token_permissions(db, tok):
        raise PermissionDenied("this token does not have the 'read' permission; nothing was changed")
    return tok


def _steward_for(db: Session, tok: ApiToken) -> tuple[StewardAssignment | None, set[str]]:
    """The assignment if this token is its executor, and the conversations it covers for this token."""
    a = db.scalar(select(StewardAssignment).where(StewardAssignment.executor_token_id == tok.id))
    return (a, set(stw._scope(db, a, tok))) if a is not None else (None, set())


def _steward_could(db: Session, action: str, cid: str) -> bool:
    a = stw.assignment(db)
    if a.executor_token_id is None or not (a.actions or {}).get(STEWARD_ACTION[action]):
        return False
    tok = db.get(ApiToken, a.executor_token_id)
    if tok is None or tok.revoked_at is not None or (tok.expires_at and tok.expires_at <= clock.now()):
        return False
    return cid in set(stw._scope(db, a, tok))


def _open_work(db: Session, cid: str) -> int:
    from .work import OPEN, _outstanding

    return sum(1 for w in db.scalars(select(WorkItem).where(WorkItem.conversation_id == cid))
               if w.status in OPEN or _outstanding(db, w))


def _clean_items(items: list[dict[str, Any]]) -> list[dict[str, Any]]:
    if not items:
        raise Invalid("items is empty: give one entry per conversation and action")
    if len(items) > MAX_ITEMS:
        raise Invalid(f"at most {MAX_ITEMS} items per request")
    out, seen = [], set()
    for it in items:
        if not isinstance(it, dict):
            raise Invalid("each item is {conversation_id, action, title?, description?}")
        cid, action = str(it.get("conversation_id") or "").strip(), str(it.get("action") or "").strip()
        if not cid.startswith("conv_"):
            raise Invalid("each item needs an exact conversation_id (conv_...); look titles up with list_conversations")
        if action not in ACTIONS:
            raise Invalid(f"action must be one of {', '.join(ACTIONS)}")
        if (cid, action) in seen:
            raise Invalid(f"{cid} / {action} is listed twice")
        seen.add((cid, action))
        e: dict[str, Any] = {"conversation_id": cid, "action": action}
        for f in ("title", "description", "expected_title", "expected_description"):
            if it.get(f) is not None:
                e[f] = str(it[f])
        out.append(e)
    return out


def _status(items: list[dict[str, Any]]) -> str:
    outs = [i.get("outcome") for i in items]
    if any(o == "queued" for o in outs):
        return "pending"
    if all(o in DONE for o in outs):
        return "done"
    if not any(o in DONE for o in outs):
        return "refused"
    return "partial"


def _apply(db: Session, settings: Settings, req: StewardRequest, item: dict[str, Any], actor: dict[str, Any]) -> None:
    """Perform one authorized item; record the outcome (and the operation) on the item."""
    cid, action = item["conversation_id"], item["action"]
    c = db.scalar(select(Conversation).where(Conversation.id == cid, Conversation.deleted_at.is_(None)).with_for_update())

    def op(kind: str, before: dict[str, Any] | None, after: dict[str, Any] | None, targets: list[str] | None = None) -> None:
        o = StewardOperation(run_id=None, request_id=req.id, actor=actor, kind=kind, conversation_id=cid, status="done",
                             before=before, after=after, targets=targets or [], note=(req.text or "")[:500])
        db.add(o)
        db.flush()
        item["operation_id"] = o.id

    if action in ("archive", "unarchive"):
        want = action == "archive"
        if (c.archived_at is not None) == want:
            item["outcome"], item["message"] = "unchanged", "already archived" if want else "not archived"
            return
        c.archived_at = clock.now() if want else None
        op("archive", {"archived": not want}, {"archived": want})
        item["outcome"] = "done"
        item["message"] = "archived; files and messages unchanged" if want else "restored to the conversation list"
        if want:
            n = _open_work(db, cid)
            if n:
                item["open_work"] = n
                item["message"] += (f"; {n} unfinished task(s) continue and stay listed under 任务 (archiving does "
                                    "not cancel them)")
        return
    if action in ("rename", "describe"):
        field = "title" if action == "rename" else "description"
        if item.get(field) is None:
            raise Invalid(f"{action} needs {field}")
        current = getattr(c, field)
        expected = item.get(f"expected_{field}")
        if expected is not None and expected != current:
            item["outcome"], item["message"] = "refused", f"the {field} changed since you read it; nothing was changed"
            return
        new = _clean_title(item[field]) if field == "title" else item[field].replace("\r\n", "\n")[:20000]
        if new == current:
            item["outcome"], item["message"] = "unchanged", f"the {field} is already this"
            return
        setattr(c, field, new)
        if field == "description":
            c.description_updated_at = clock.now()
        op(action, {field: current}, {field: new})
        item["outcome"], item["message"] = "done", f"{field} updated"
        return
    ids = stw.index_candidates(db, settings, cid)
    if not ids:
        item["outcome"], item["message"] = "unchanged", "no new supported files to index"
        return
    res = idx_svc.request_index(db, settings, cid, ids)
    op("index", None, {"queued": res["queued"]}, ids)
    item["outcome"], item["message"] = "done", f"queued {res['queued']} file(s) for indexing"


def _who(tok: ApiToken, via: str) -> dict[str, Any]:
    return {"kind": "token", "token_id": tok.id, "token_name": tok.name, "via": via}


def request_dict(db: Session, r: StewardRequest) -> dict[str, Any]:
    titles = {c.id: c.title for c in db.scalars(select(Conversation).where(
        Conversation.id.in_([i["conversation_id"] for i in r.items] or [""]), Conversation.deleted_at.is_(None)))}
    items = [{**i, "conversation_title": titles.get(i["conversation_id"])} for i in r.items]
    return {"request_id": r.id, "status": r.status, "summary": r.summary or summarize(r.items),
            "requested_by": r.requested_by, "source": r.source, "text": r.text, "items": items,
            "created_at": iso(r.created_at), "completed_at": iso(r.completed_at),
            "note": NOT_STORAGE if any(i["action"] == "archive" for i in r.items) else None}


def summarize(items: list[dict[str, Any]]) -> str:
    """One plain sentence (or two) for the user; ids and reasons stay in items."""
    def n(action: str, outcome: str = "done") -> int:
        return sum(1 for i in items if i["action"] == action and i.get("outcome") == outcome)

    def conv(k: int) -> str:
        return f"{k} conversation" + ("" if k == 1 else "s")

    parts = []
    if n("archive"):
        parts.append(f"Archived {conv(n('archive'))}. " + ("Its" if n("archive") == 1 else "Their") +
                     " files are still available.")
        work = sum(i.get("open_work", 0) for i in items if i["action"] == "archive" and i.get("outcome") == "done")
        if work:
            parts.append(f"{work} unfinished task(s) in them continue.")
    if n("unarchive"):
        parts.append(f"Restored {conv(n('unarchive'))} from the archive.")
    if n("rename"):
        parts.append(f"Renamed {conv(n('rename'))}.")
    if n("describe"):
        parts.append(f"Updated the description of {conv(n('describe'))}.")
    if n("index"):
        parts.append(f"Queued new files of {conv(n('index'))} for indexing.")
    same = sum(1 for i in items if i.get("outcome") == "unchanged")
    if same:
        parts.append(f"{same} already as requested.")
    queued = sum(1 for i in items if i.get("outcome") == "queued")
    if queued:
        parts.append(f"{queued} waiting for the Steward.")
    refused = sum(1 for i in items if i.get("outcome") in ("refused", "declined"))
    if refused:
        parts.append(f"{refused} not done (see items).")
    return " ".join(parts) or "Nothing to do."


def organize(settings: Settings, p: Principal, *, items: list[dict[str, Any]], idempotency_key: str,
             request: str | None = None, source: str | None = None, request_id: str | None = None) -> dict[str, Any]:
    """Perform (or file for the Steward) one batch. With request_id: the Steward performs a filed request
    (its items come from the stored request; `items` may narrow them)."""
    key = rec._check_key(idempotency_key)
    clean = _clean_items(items) if items or not request_id else []
    digest = rec._digest("organize_conversations", {"items": clean, "request_id": request_id, "request": request or ""})

    def replay(db: Session) -> dict[str, Any]:
        tok = _token(db, p)
        rid = rec._replay(db, tok, key, "organize_conversations", digest)
        if rid is None:
            raise Invalid("the earlier request with this idempotency_key did not complete; retry it")
        r = db.get(StewardRequest, rid)
        return {**request_dict(db, r), "replayed": True}

    def write(db: Session) -> dict[str, Any]:
        tok = _token(db, p)
        rid = rec._replay(db, tok, key, "organize_conversations", digest)
        if rid is not None:
            return {**request_dict(db, db.get(StewardRequest, rid)), "replayed": True}
        perms = set(token_permissions(db, tok))
        scope = token_conversation_ids(db, tok) or set()
        a, steward_scope = _steward_for(db, tok)
        acts = (a.actions or {}) if a else {}
        now = clock.now()
        if request_id:
            req = db.scalar(select(StewardRequest).where(StewardRequest.id == request_id).with_for_update())
            if req is None or a is None:
                raise NotFound(f"request {request_id} not found")
            if req.status != "pending":
                raise Invalid(f"request {request_id} is {req.status}; nothing was changed")
            wanted = {(i["conversation_id"], i["action"]): i for i in clean}
            todo = [i for i in req.items if i.get("outcome") == "queued"
                    and (not wanted or (i["conversation_id"], i["action"]) in wanted)]
            for i in todo:  # the Steward supplies values the requester left to it (e.g. a new title)
                w = wanted.get((i["conversation_id"], i["action"]), {})
                for f in ("title", "description", "expected_title", "expected_description"):
                    if w.get(f) is not None:
                        i[f] = w[f]
            items_now = [dict(i) for i in req.items]
            by_key = {(i["conversation_id"], i["action"]): i for i in items_now}
            for i in todo:
                e = by_key[(i["conversation_id"], i["action"])]
                cid, action = e["conversation_id"], e["action"]
                if not acts.get(STEWARD_ACTION[action]):
                    e["outcome"], e["message"] = "refused", f"the Steward's '{STEWARD_ACTION[action]}' action is not enabled"
                elif cid not in steward_scope:
                    e["outcome"], e["message"] = "refused", "this conversation is not in the Steward's scope"
                elif action in ("rename", "describe") and e.get("title" if action == "rename" else "description") is None:
                    e["outcome"], e["message"] = "refused", f"no new {'title' if action == 'rename' else 'description'} given"
                else:
                    _apply(db, settings, req, e, _who(tok, "steward"))
                e["performed_at"] = iso(now)
            req.items = items_now
        else:
            req = StewardRequest(requested_by=_who(tok, "request"), source=rec.clean_label(source),
                                 text=(request or "").strip()[:4000], items=clean, status="pending",
                                 created_at=now, updated_at=now)
            db.add(req)
            db.flush()
            items_now = [dict(i) for i in clean]
            for e in items_now:
                cid, action = e["conversation_id"], e["action"]
                visible = cid in scope and db.scalar(select(Conversation.id).where(
                    Conversation.id == cid, Conversation.deleted_at.is_(None))) is not None
                needs_value = action in ("rename", "describe") and e.get("title" if action == "rename" else "description") is None
                if not visible:
                    e["outcome"], e["message"] = "refused", "conversation not found (or not accessible to this token)"
                elif ORGANIZE in perms and not needs_value:
                    _apply(db, settings, req, e, _who(tok, "organize"))
                elif (a is not None and cid in steward_scope and acts.get(STEWARD_ACTION[action])
                      and action not in ("archive", "unarchive") and not needs_value):
                    _apply(db, settings, req, e, _who(tok, "steward"))
                elif a is None and (perms & {MANAGE_WORK, ORGANIZE}) and _steward_could(db, action, cid):
                    e["outcome"] = "queued"
                    e["message"] = "waiting for the Steward (it acts the next time its executor checks for work)"
                else:
                    e["outcome"] = "refused"
                    e["message"] = ("no agent may do this: give a token the 整理会话 (organize) permission, or enable "
                                    f"the '{STEWARD_ACTION[action]}' action for the Steward in Settings → 管家")
            req.items = items_now
        req.status = _status(req.items)
        req.updated_at = now
        if req.status != "pending":
            req.completed_at = now
        req.summary = summarize(req.items)
        rec._remember(db, tok, key, "organize_conversations", digest, req.id)
        return {**request_dict(db, req), "replayed": False}

    return rec._idempotent(write, replay)


def close(p: Principal, *, request_id: str, summary: str) -> dict[str, Any]:
    """The Steward declines the items of a filed request it will not perform, with a short reason."""
    from ..db import session_scope

    with session_scope() as db:
        tok = _token(db, p)
        a, _ = _steward_for(db, tok)
        req = db.scalar(select(StewardRequest).where(StewardRequest.id == request_id).with_for_update())
        if req is None or a is None:
            raise NotFound(f"request {request_id} not found")
        if req.status == "pending":
            items = [dict(i) for i in req.items]
            for i in items:
                if i.get("outcome") == "queued":
                    i["outcome"], i["message"] = "declined", (summary or "").strip()[:500] or "declined by the Steward"
            req.items = items
            req.status = _status(items)
            req.completed_at = req.updated_at = clock.now()
            req.summary = summarize(items)
        return request_dict(db, req)


def get(p: Principal, request_id: str) -> dict[str, Any]:
    """The requester, the Steward's executor or the web user may read a request."""
    from ..db import session_scope

    with session_scope() as db:
        req = db.get(StewardRequest, request_id)
        if req is None:
            raise NotFound(f"request {request_id} not found")
        if p.kind == "token":
            a = db.scalar(select(StewardAssignment).where(StewardAssignment.executor_token_id == p.token_id))
            if req.requested_by.get("token_id") != p.token_id and a is None:
                raise NotFound(f"request {request_id} not found")
        return request_dict(db, req)


def pending_for_steward(db: Session, p: Principal) -> list[dict[str, Any]]:
    """For list_my_work: filed requests the Steward's executor should handle now (no pass needed)."""
    from .agents import accepting

    if p.kind != "token" or not accepting(db, p):
        return []
    a = db.scalar(select(StewardAssignment).where(StewardAssignment.executor_token_id == p.token_id))
    if a is None:
        return []
    rows = db.scalars(select(StewardRequest).where(StewardRequest.status == "pending")
                      .order_by(StewardRequest.created_at).limit(20))
    out = []
    for r in rows:
        d = request_dict(db, r)
        d["items"] = [i for i in d["items"] if i.get("outcome") == "queued"]
        d["how"] = ("perform with organize_conversations(request_id=..., items=[{conversation_id, action, title?/"
                    "description? for what you were asked to write}], idempotency_key); decline what you will not do "
                    "with close_steward_request(request_id, summary)")
        out.append(d)
    return out


def recent(db: Session, limit: int = 20) -> list[dict[str, Any]]:
    """Web user: recent direct requests with their operations (for the 管家 page)."""
    out = []
    for r in db.scalars(select(StewardRequest).order_by(StewardRequest.created_at.desc()).limit(limit)):
        d = request_dict(db, r)
        d["operations"] = [stw._op_dict(o) for o in db.scalars(
            select(StewardOperation).where(StewardOperation.request_id == r.id).order_by(StewardOperation.created_at))]
        out.append(d)
    return out
