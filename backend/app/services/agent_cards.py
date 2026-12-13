"""Owner-published, unverified presentation metadata. Never used for authorization."""
import unicodedata

from sqlalchemy import select

from ..db import control_session, get_current_tenant, session_scope
from ..models import Agent, AgentCredential, ProjectAgent
from ..security.permissions import PermissionDenied
from .conversations import Invalid


def clean(description, tags):
    if len(description) > 300 or len(tags) > 6:
        raise Invalid("介绍最多 300 字，标签最多 6 个 / profile too long")
    description = description.strip()
    tags = list(dict.fromkeys(tag.strip() for tag in tags))
    if any(not t or len(t) > 20 or any(c in t for c in ",，\n") for t in tags):
        raise Invalid("标签需为 1–20 字 / invalid tag")
    if any(unicodedata.category(c) in ("Cc", "Cs") or c in "\u202a\u202b\u202c\u202d\u202e\u2066\u2067\u2068\u2069"
           for c in description.replace("\n", "") + "".join(tags)):
        raise Invalid("Invalid control character")
    if not description and not tags:
        raise Invalid("请填写介绍或标签 / empty profile")
    return {"description": description, "tags": tags}


def change(uid, aid, action, version, description, tags):
    from .agents import owned
    with control_session() as db:
        a = owned(db, uid, aid, lock=True)
        if version != a.card.get("version", 0):
            raise Invalid("名片已更新，请重新打开 / reopen the updated card")
        card = {"version": version + 1, "published": a.card.get("published")}
        if action == "publish":
            card["published"] = clean(description, tags)
        elif action == "withdraw":
            card["published"] = None
        elif action == "request":
            card["requested"] = True
        elif action != "cancel":
            raise Invalid("Unknown action")
        a.card = card
        return card


def requested(p):
    ctx = get_current_tenant()
    if ctx is None or ctx.space_id is not None:
        return False
    with control_session() as db:
        return bool(db.scalar(select(Agent.card["requested"]).join(AgentCredential).where(
            Agent.owner_user_id == ctx.user_id, AgentCredential.token_id == p.token_id)))


def propose(p, description, tags):
    from .organizations import source_token
    ctx = get_current_tenant()
    if p.kind != "token" or ctx is None or ctx.space_id is not None:
        raise PermissionDenied("Use your original personal connection")
    with session_scope() as db:
        a = db.scalar(select(Agent).join(AgentCredential).where(
            Agent.owner_user_id == ctx.user_id, AgentCredential.token_id == p.token_id).with_for_update(of=Agent))
        cred = db.get(AgentCredential, a.id) if a else None
        if not cred or cred.token_id != p.token_id or not source_token(db, cred, lock=True) or not a.card.get("requested"):
            raise PermissionDenied("Your owner must request a profile draft first")
        a.card = {"version": a.card["version"] + 1, "published": a.card.get("published"),
                  "draft": clean(description, tags)}
        return {"saved": True, "published": False}


def attach(db, items, key="token_id"):
    """Only enrich already visible peers. Fetch public fields in a single query."""
    ctx = get_current_tenant()
    if not items or not ctx:
        return items
    if ctx.space_id is not None:
        binding = ProjectAgent
        tid = binding.project_token_id
        scope = (binding.space_id == ctx.space_id) & binding.revoked_at.is_(None)
    else:
        binding = AgentCredential
        tid = binding.token_id
        scope = binding.owner_user_id == ctx.user_id
    rows = db.execute(select(tid, Agent.card["published"]).join(Agent, Agent.id == binding.agent_id)
                      .where(scope, tid.in_([i[key] for i in items])))
    cards = {t: c for t, c in rows if c}
    for item in items:
        if item[key] in cards:
            item["profile"] = cards[item[key]]
    return items
