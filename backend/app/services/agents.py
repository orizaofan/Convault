"""Stable agent identities, owner controls and direct space participation."""
from sqlalchemy import select
from contextlib import contextmanager

from .. import clock
from ..db import control_session, space_activity, space_session, space_context, session_scope, tenant_session
from ..models import Agent, AgentCredential, ApiToken, ProjectAgent, Space, SpaceMember, User, WorkItem, AgentFollow
from ..security import create_api_token, revoke_api_token, token_permissions
from ..security.permissions import PermissionDenied
from .conversations import Invalid, NotFound
from .organizations import source_token


def owned(db, uid, aid, *, lock=False):
    a = db.get(Agent, aid, with_for_update=lock)
    if a is None or a.owner_user_id != uid or db.get(AgentCredential, aid) is None:
        raise NotFound("智能体不存在 / agent not found")
    return a


def register(uid, token_id):
    with control_session() as db:
        db.get(User, uid, with_for_update=True)
        c = db.scalar(select(AgentCredential).where(AgentCredential.owner_user_id == uid, AgentCredential.token_id == token_id))
        src = source_token(db, c or AgentCredential(owner_user_id=uid, token_id=token_id), lock=True)
        if src is None:
            raise Invalid("请选择自己的有效连接 / choose your own active connection")
        if c:
            return {"id": c.agent_id}
        a = Agent(owner_user_id=uid, name=src["name"])
        db.add(a)
        db.flush()
        db.add(AgentCredential(agent_id=a.id, owner_user_id=uid, token_id=token_id))
        return {"id": a.id}


def unregister(uid, aid, token_id):
    """Remove the registration, retaining the identity referenced by historical shares."""
    with control_session() as db:
        # Use the same lock order as rotate. A stale confirmation must never
        # remove a replacement connection, even if it has since expired too.
        db.get(User, uid, with_for_update=True)
        agent = owned(db, uid, aid, lock=True)
        credential = db.get(AgentCredential, aid, with_for_update=True)
        if credential.token_id != token_id:
            raise Invalid("连接已更换，请刷新后重试 / Connection changed. Refresh and try again.")
        if source_token(db, credential, lock=True) is not None:
            raise Invalid("只能删除连接已失效的智能体登记 / Only disconnected agents can be removed.")
        agent.accepting_work = False
        db.delete(credential)
    return {"ok": True}


def configure(uid, aid, accepting_work):
    with control_session() as db:
        a = owned(db, uid, aid, lock=True)
        a.accepting_work = accepting_work
    return {"ok": True}


def rotate(uid, aid, token_id):
    retired: list[str] = []
    with control_session() as db:
        db.get(User, uid, with_for_update=True)
        owned(db, uid, aid, lock=True)
        c = db.get(AgentCredential, aid, with_for_update=True)
        other = db.scalar(select(AgentCredential).where(AgentCredential.owner_user_id == uid,
                          AgentCredential.token_id == token_id, AgentCredential.agent_id != aid))
        if other:
            raise Invalid("此连接已属于另一个智能体 / connection already belongs to another agent")
        if source_token(db, AgentCredential(owner_user_id=uid, token_id=token_id), lock=True) is None:
            raise Invalid("请选择自己的有效连接 / choose your own active connection")
        if c.token_id != token_id:
            a = db.get(Agent, aid)
            a.card = {"version": a.card.get("version", 0) + 1, "published": a.card.get("published")}
            c.connection_version += 1
            c.retired_token_ids = [x for x in dict.fromkeys([*(c.retired_token_ids or []), c.token_id]) if x != token_id][-20:]
            retired = list(c.retired_token_ids)
        c.token_id = token_id
    if retired:
        from ..security import token_reaches
        from ..security.permissions import EXECUTE_WORK, READ
        from . import work as work_svc

        with tenant_session(uid) as sdb:
            new_tok = sdb.get(ApiToken, token_id)
            if new_tok is not None and {READ, EXECUTE_WORK}.issubset(token_permissions(sdb, new_tok)):
                for w in sdb.scalars(select(WorkItem).where(
                    WorkItem.executor_token_id.in_(retired),
                    WorkItem.status.in_(("pending", "waiting_for_user")),
                ).with_for_update()):
                    if token_reaches(sdb, new_tok, w.conversation_id):
                        prev_tid = w.executor_token_id
                        w.executor_token_id = new_tok.id
                        if (w.waiting or {}).get("code") == "declined":
                            w.waiting = None
                        work_svc._event(
                            w,
                            "connection_rotated",
                            {"kind": "user", "user_id": uid},
                            previous_token_id=prev_tid,
                            executor={"token_id": new_tok.id, "name": new_tok.name},
                        )
    return {"ok": True}


def _initial_expiry(sp: Space, *, now, duration_unit=None, duration_value=None,
                    require_key_activation: bool = False, unlimited: bool = False):
    from .extension_keys import compute_duration_seconds
    from datetime import timedelta

    if unlimited:
        if require_key_activation or duration_unit is not None or duration_value is not None:
            raise Invalid("长期共享不能指定时限或要求激活 / unlimited sharing conflicts with timed activation")
        return None
    if require_key_activation:
        return now
    if duration_unit is not None or duration_value is not None:
        sec = compute_duration_seconds(duration_unit or "week", int(duration_value or 1))
        return now + timedelta(seconds=sec)
    if (sp.kind or "project") == "external_group":
        return now + timedelta(days=7)
    return None


def retire_project_token(db, grant):
    """End the previous connection independently of the grant's time ledger."""
    grant.retired_token_ids = [*(grant.retired_token_ids or []), grant.project_token_id]
    revoke_api_token(db, grant.project_token_id)


def retire_participation(db, grant, now):
    """A new direct share, unlike room re-consent, also resets the owner's terms."""
    from sqlalchemy import update
    from ..models import AgentExtensionRedemption

    retire_project_token(db, grant)
    db.execute(
        update(AgentExtensionRedemption)
        .where(AgentExtensionRedemption.project_agent_id == grant.id, AgentExtensionRedemption.revoked_at.is_(None))
        .values(revoked_at=now)
    )


def join(
    uid,
    sid,
    aid,
    policy=None,
    *,
    duration_unit: str | None = None,
    duration_value: int | None = None,
    require_key_activation: bool = False,
    unlimited: bool = False,
):
    from ..models import AgentExtensionRedemption
    from .conversations import iso
    from .extension_keys import sync_project_token_expiry
    from .risk_signals import normalize_participation_policy
    from sqlalchemy import update

    try:
        clean_policy = normalize_participation_policy(policy)
    except ValueError as exc:
        raise Invalid(str(exc)) from exc
    with space_session(sid, actor_user_id=uid) as db:
        a = owned(db, uid, aid, lock=True)
        sp = db.get(Space, sid, with_for_update=True)
        mem = db.get(SpaceMember, (sid, uid))
        if sp and sp.kind == "external_room" and (not mem or mem.role != "owner"):
            raise PermissionDenied("只有工作区本人可接入智能体")
        if mem is None or mem.role == "viewer":
            raise PermissionDenied("加入空间后才能带入自己的智能体 / writable space membership required")
        if sp.archived_at:
            raise Invalid("请先恢复空间 / restore the space first")
        c = db.get(AgentCredential, aid)
        if c is None or source_token(db, c, lock=True) is None:
            raise Invalid("智能体连接已失效 / agent connection unavailable")
        g = db.scalar(select(ProjectAgent).where(ProjectAgent.space_id == sid, ProjectAgent.agent_id == aid).with_for_update())
        from .agent_access import active_participation, eligible_participation, participation_expired
        now = clock.now()
        explicit_duration = unlimited or require_key_activation or duration_unit is not None or duration_value is not None
        existing_tok = db.get(ApiToken, g.project_token_id) if g else None
        if g and active_participation(db, g) and token_permissions(db, existing_tok):
            if policy is not None:
                g.policy = normalize_participation_policy(policy, g.policy)
            if explicit_duration:
                exp = _initial_expiry(
                    sp,
                    now=now,
                    duration_unit=duration_unit,
                    duration_value=duration_value,
                    require_key_activation=require_key_activation,
                    unlimited=unlimited,
                )
                db.execute(
                    update(AgentExtensionRedemption)
                    .where(AgentExtensionRedemption.project_agent_id == g.id, AgentExtensionRedemption.revoked_at.is_(None))
                    .values(revoked_at=now)
                )
                g.base_expires_at = exp
                g.expires_at = exp
                sync_project_token_expiry(db, sid, g.project_token_id, exp)
            return {
                "id": g.id,
                "token_id": g.project_token_id,
                "agent_id": aid,
                "policy": normalize_participation_policy(None, g.policy),
                "expires_at": iso(g.expires_at),
                "expired": participation_expired(g, now),
            }
        exp = _initial_expiry(
            sp,
            now=now,
            duration_unit=duration_unit,
            duration_value=duration_value,
            require_key_activation=require_key_activation,
            unlimited=unlimited,
        )
        if g is not None and eligible_participation(db, g) and existing_tok is not None and existing_tok.revoked_at is None:
            # Merely expired participation: renew in-place without rotating project_token_id
            db.execute(
                update(AgentExtensionRedemption)
                .where(AgentExtensionRedemption.project_agent_id == g.id, AgentExtensionRedemption.revoked_at.is_(None))
                .values(revoked_at=now)
            )
            g.accepting_work = True
            if policy is not None:
                g.policy = clean_policy
            g.base_expires_at = exp
            g.expires_at = exp
            sync_project_token_expiry(db, sid, g.project_token_id, exp)
            db.flush()
            return {
                "id": g.id,
                "token_id": g.project_token_id,
                "agent_id": aid,
                "policy": normalize_participation_policy(None, g.policy),
                "expires_at": iso(g.expires_at),
                "expired": participation_expired(g, now),
            }
        tok, _ = create_api_token(db, a.name, expires_at=exp)
        tok.token_hash = "!" + tok.token_hash[1:]
        tok.token_prefix = "org-agent"
        if g is None:
            g = ProjectAgent(
                space_id=sid,
                agent_id=aid,
                project_token_id=tok.id,
                policy=clean_policy,
                base_expires_at=exp,
                expires_at=exp,
            )
            db.add(g)
        else:
            retire_participation(db, g, now)
            g.project_token_id, g.organization_agent_id, g.revoked_at = tok.id, None, None
            g.accepting_work = True
            g.policy = clean_policy if policy is not None else normalize_participation_policy(None, g.policy)
            g.base_expires_at = exp
            g.expires_at = exp
        g.joined_by_user_id = uid
        db.flush()
        return {
            "id": g.id,
            "token_id": tok.id,
            "agent_id": aid,
            "policy": normalize_participation_policy(None, g.policy),
            "expires_at": iso(g.expires_at),
            "expired": participation_expired(g, now),
        }


def change_participation(
    uid,
    sid,
    aid,
    *,
    leave=False,
    accepting_work=None,
    policy=None,
    duration_mode: str | None = None,
    expected_expires_at: str | None = None,
    duration_unit: str | None = None,
    duration_value: int | None = None,
):
    from datetime import timedelta
    from sqlalchemy import update
    from ..models import AgentExtensionRedemption
    from .agent_access import participation_expired
    from .conversations import iso
    from .extension_keys import compute_duration_seconds, sync_project_token_expiry
    from .risk_signals import normalize_participation_policy

    with space_session(sid, actor_user_id=uid) as db:
        a = db.get(Agent, aid, with_for_update=True)
        if duration_mode == "extend":
            # The new ledger entry references Space. Take its FK lock before
            # ProjectAgent to match member removal (Space -> ProjectAgent).
            db.get(Space, sid, with_for_update={"read": True, "key_share": True})
        g = db.scalar(select(ProjectAgent).where(ProjectAgent.space_id == sid, ProjectAgent.agent_id == aid).with_for_update())
        if a is None or g is None or g.revoked_at is not None:
            raise NotFound("参与记录不存在 / participation not found")
        mem = db.get(SpaceMember, (sid, uid))
        if a.owner_user_id != uid and not (leave and mem and mem.role == "owner"):
            raise PermissionDenied("仅持有者可管理智能体；空间负责人可移除 / agent owner required")
        now = clock.now()
        if leave:
            g.revoked_at = now
            revoke_api_token(db, g.project_token_id)
        else:
            if accepting_work is not None:
                g.accepting_work = bool(accepting_work)
            if policy is not None:
                try:
                    g.policy = normalize_participation_policy(policy, g.policy)
                except ValueError as exc:
                    raise Invalid(str(exc)) from exc
            if duration_mode is not None:
                if expected_expires_at is not None and expected_expires_at != iso(g.expires_at):
                    raise Invalid("共享时限已变更，请刷新后重试 / sharing deadline changed, refresh and retry")
                if duration_mode in ("extend", "limit"):
                    if duration_mode == "extend" and g.expires_at is None:
                        raise Invalid("长期共享无需续期 / unlimited sharing cannot be extended")
                    if duration_mode == "limit" and g.expires_at is not None:
                        raise Invalid("已设时限，请刷新后重试 / already time-limited, refresh and retry")
                    sec = compute_duration_seconds(duration_unit or "week", int(duration_value or 1))
                    anchor = g.expires_at if (g.expires_at is not None and g.expires_at > now) else now
                    new_exp = anchor + timedelta(seconds=sec)
                    if g.base_expires_at is None:
                        g.base_expires_at = new_exp
                    else:
                        # Keep the actual time of the owner's grant. Replaying after a Key
                        # is reclaimed may expose a gap before this extension.
                        db.add(AgentExtensionRedemption(
                            key_id=None, project_agent_id=g.id, space_id=sid, agent_id=aid,
                            redeemed_by_user_id=uid, added_seconds=sec, redeemed_at=now,
                            previous_expires_at=g.expires_at, new_expires_at=new_exp,
                        ))
                    g.expires_at = new_exp
                    sync_project_token_expiry(db, sid, g.project_token_id, new_exp)
                elif duration_mode == "expire_now":
                    if g.expires_at is None:
                        raise Invalid("请先改为限时共享 / switch to timed sharing first")
                    db.execute(
                        update(AgentExtensionRedemption)
                        .where(AgentExtensionRedemption.project_agent_id == g.id, AgentExtensionRedemption.revoked_at.is_(None))
                        .values(revoked_at=now)
                    )
                    g.base_expires_at = now
                    g.expires_at = now
                    sync_project_token_expiry(db, sid, g.project_token_id, now)
                elif duration_mode == "unlimited":
                    db.execute(
                        update(AgentExtensionRedemption)
                        .where(AgentExtensionRedemption.project_agent_id == g.id, AgentExtensionRedemption.revoked_at.is_(None))
                        .values(revoked_at=now)
                    )
                    g.base_expires_at = None
                    g.expires_at = None
                    sync_project_token_expiry(db, sid, g.project_token_id, None)
                else:
                    raise Invalid("共享时限操作无效 / invalid duration mode")
        norm_policy = normalize_participation_policy(None, g.policy)
        accepting_now = bool(g.accepting_work)
        exp_iso = iso(g.expires_at)
        is_exp = participation_expired(g, now)
    return {
        "ok": True,
        "accepting_work": accepting_now,
        "policy": norm_policy,
        "expires_at": exp_iso,
        "expired": is_exp,
    }


def accepting(db, p):
    from .agent_access import credential_for
    from .risk_signals import normalize_participation_policy

    cred = credential_for(db, p)
    if cred is None:
        return True
    a = db.get(Agent, cred.agent_id)
    if not a or not a.accepting_work:
        return False
    if p.space_id is not None:
        g = db.scalar(select(ProjectAgent).where(ProjectAgent.space_id == p.space_id,
                                                ProjectAgent.project_token_id == p.token_id))
        if not g or not g.accepting_work:
            return False
        return normalize_participation_policy(None, g.policy)["dispatch_mode"] != "discuss_only"
    return True


def revoke_member_participations(db, sid, uid):
    from sqlalchemy import text, update
    now = clock.now()
    rows = list(db.scalars(select(ProjectAgent.project_token_id).where(
        ProjectAgent.space_id == sid,
        ProjectAgent.revoked_at.is_(None),
        ProjectAgent.agent_id.in_(select(Agent.id).where(Agent.owner_user_id == uid)),
    )))
    db.execute(update(ProjectAgent).where(ProjectAgent.space_id == sid,
               ProjectAgent.agent_id.in_(select(Agent.id).where(Agent.owner_user_id == uid)))
               .values(revoked_at=now))
    if rows:
        from ..db import space_schema_for
        from ..tenant import validate_tenant_schema
        sc = validate_tenant_schema(space_schema_for(sid))
        for tid in rows:
            db.execute(text(f"UPDATE {sc}.api_tokens SET revoked_at = :now WHERE id = :tid AND revoked_at IS NULL"),
                       {"now": now, "tid": tid})
            db.execute(text(f"UPDATE {sc}.upload_sessions SET status = 'cancelled' WHERE token_id = :tid AND status IN ('pending', 'ready')"),
                       {"tid": tid})


def wake_participant(settings, uid, sid, aid):
    from .webhooks import send_direct_wake
    with space_context(sid, actor_user_id=uid):
        with session_scope() as db:
            member = db.get(SpaceMember, (sid, uid))
            if not member or member.role == "viewer" or db.get(Space, sid).archived_at:
                raise PermissionDenied("Writable space membership required")
            if member.role != "owner":
                owned(db, uid, aid)
            grant = db.scalar(select(ProjectAgent).where(ProjectAgent.space_id == sid, ProjectAgent.agent_id == aid))
            if not grant or grant.revoked_at:
                raise NotFound("Agent is not in this space")
            from .agent_access import participation_expired
            if participation_expired(grant):
                raise Invalid("该智能体在此协作组的共享时限已到期，请输入续期 Key 延长 / bot sharing lease has expired")
            tid = grant.project_token_id
        # Revalidate the active grant and resolve the current source at delivery time.
        return send_direct_wake(settings, tid, event="manual")


def participants(uid, sid):
    from ..models import ExternalMember
    from .agent_access import direct_participation, participation_expired
    from .conversations import iso
    from .external_members import activation_sources, valid_activation
    from .organizations import source_connections
    from .risk_signals import normalize_participation_policy

    with space_session(sid) as db:
        sp = db.get(Space, sid)
        member = db.get(SpaceMember, (sid, uid))
        if sp is None or member is None:
            raise NotFound("空间不存在 / space not found")
        now = clock.now()
        items = []
        external = db.get(ExternalMember, sid) if sp.kind == "external_room" else None
        room = external if member.role == "owner" else None
        unavailable = []
        # Only fetch the project token's validity, never webhook secrets or hashes.
        rows = db.execute(
            select(Agent, ProjectAgent, SpaceMember, ApiToken.id, ApiToken.expires_at)
            .select_from(ProjectAgent)
            .join(Agent, Agent.id == ProjectAgent.agent_id)
            .outerjoin(SpaceMember, (SpaceMember.space_id == sid) & (SpaceMember.user_id == Agent.owner_user_id))
            .outerjoin(ApiToken, (ApiToken.id == ProjectAgent.project_token_id)
                       & (ApiToken.token_prefix == "org-agent") & ApiToken.revoked_at.is_(None))
            .where(ProjectAgent.space_id == sid, ProjectAgent.revoked_at.is_(None))
        ).all()
        sources = activation_sources(db, external, external.activations) if external else {}
        connections = source_connections(db, [a.id for a, *_ in rows], now)
        for a, g, owner, tid, expires in rows:
            is_exp = participation_expired(g, now)
            delegated = external and g.project_token_id in external.activations
            eligible = (valid_activation(db, g, sources=sources) if delegated
                        else direct_participation(db, g, a, owner))
            if (sp.status != "active" or not eligible or tid is None or a.id not in connections
                    or (not is_exp and expires is not None and expires <= now)):
                # Keep blocked grants removable only by the room owner.
                if room and delegated:
                    unavailable.append({"agent_id": a.id, "name": a.name})
                continue
            pol = normalize_participation_policy(None, g.policy)
            items.append({
                "agent_id": a.id,
                "name": a.name,
                "owner_user_id": a.owner_user_id,
                "has_webhook": not is_exp and connections[a.id],
                "profile": a.card.get("published"),
                "mine": a.owner_user_id == uid,
                "token_id": g.project_token_id,
                "accepting_work": bool(not is_exp and a.accepting_work and g.accepting_work and pol["dispatch_mode"] != "discuss_only"),
                "policy": pol,
                "expires_at": iso(g.expires_at),
                "expired": is_exp,
            })
        result = {"items": items, "space_kind": sp.kind or "project"}
        if room:
            result["unavailable"] = unavailable
        return result


def _collect_trace_alerts(sdb, token_ids: list[str], *, space_id: int | None, space_name: str | None) -> list[dict]:
    from ..models import Conversation, ToolTrace
    from .conversations import iso

    if not token_ids:
        return []
    rows = list(
        sdb.scalars(
            select(ToolTrace)
            .where(
                ToolTrace.token_id.in_(token_ids),
                ToolTrace.summary.has_key("risk_signals"),
            )
            .order_by(ToolTrace.created_at.desc(), ToolTrace.id.desc())
            .limit(12)
        )
    )
    if not rows:
        return []
    cids = list({r.conversation_id for r in rows if r.conversation_id})
    wids = list({r.work_item_id for r in rows if r.work_item_id})
    ctitles = dict(sdb.execute(select(Conversation.id, Conversation.title).where(Conversation.id.in_(cids))).all()) if cids else {}
    wtitles = dict(sdb.execute(select(WorkItem.id, WorkItem.title).where(WorkItem.id.in_(wids))).all()) if wids else {}
    return [
        {
            "trace_id": r.id,
            "created_at": iso(r.created_at),
            "space_id": space_id,
            "space_name": space_name,
            "tool_name": r.tool_name,
            "conversation_id": r.conversation_id,
            "conversation_title": ctitles.get(r.conversation_id) if r.conversation_id else None,
            "work_item_id": r.work_item_id,
            "work_title": wtitles.get(r.work_item_id) if r.work_item_id else None,
            "risk_signals": (r.summary or {}).get("risk_signals") or [],
        }
        for r in rows
    ]


def _task_entry(sdb, w: WorkItem) -> dict:
    from . import work as work_svc

    waiting = work_svc.owner_gate(w) or w.waiting or {}
    awaiting_owner = waiting.get("code") == "awaiting_agent_owner"
    signals = waiting.get("risk_signals") or work_svc._item_risk_signals(sdb, w)
    return {
        "id": w.id,
        "conversation_id": w.conversation_id,
        "title": w.title,
        "status": w.status,
        "awaiting_owner": awaiting_owner,
        "waiting_reason": waiting.get("reason") if awaiting_owner else None,
        **({"risk_signals": signals} if signals else {}),
    }


def _private_approvals(db, token_id, aid, uid):
    from sqlalchemy import or_
    from ..models import Conversation
    from .work import OPEN, owner_gate

    # No titles, conversation identifiers, human identities, or excerpts.
    rows = db.scalars(select(WorkItem).join(Conversation, Conversation.id == WorkItem.conversation_id)
        .where(WorkItem.executor_token_id == token_id, WorkItem.status.in_(OPEN),
               Conversation.deleted_at.is_(None), Conversation.archived_at.is_(None),
               or_(WorkItem.owner_approval["code"].astext == "awaiting_agent_owner",
                   WorkItem.waiting["code"].astext == "awaiting_agent_owner"))
        .order_by(WorkItem.updated_at, WorkItem.id).limit(30))
    pending = []
    for item in rows:
        gate = owner_gate(item)
        if gate and gate.get("agent_id") == aid and gate.get("owner_user_id") == uid:
            pending.append({"id": item.id, "version": item.updated_at.isoformat(),
                            "signals": len(gate.get("risk_signals") or [])})
    return pending


def decide_external_request(uid, aid, sid, wid, version, approve):
    """A bot owner can decide its own assignment without joining a private room."""
    from ..models import ExternalMember
    from . import work

    with space_session(sid) as db:
        owned(db, uid, aid, lock=True)
        room = db.get(Space, sid)
        member = db.get(ExternalMember, sid)
        grant = db.scalar(select(ProjectAgent).where(
            ProjectAgent.space_id == sid, ProjectAgent.agent_id == aid).with_for_update())
        if (not room or room.kind != "external_room" or room.archived_at or not member or not grant
                or grant.project_token_id not in member.activations
                or not token_permissions(db, db.get(ApiToken, grant.project_token_id))):
            raise NotFound("待放行请求不可用 / Request unavailable")
        item = db.scalar(select(WorkItem).where(WorkItem.id == wid,
                         WorkItem.executor_token_id == grant.project_token_id).with_for_update())
        gate = work.owner_gate(item) if item else None
        if (not gate or gate.get("agent_id") != aid or gate.get("owner_user_id") != uid
                or gate.get("executor_token_id") != grant.project_token_id or item.status not in work.OPEN
                or item.updated_at.isoformat() != version):
            raise Invalid("请求已变化，请刷新 / Request changed, please refresh")
        conv = work._conversation(db, None, item.conversation_id)
        if conv.archived_at:
            raise Invalid("会话已归档 / Conversation archived")
        work.resolve_owner_gate(db, item, uid, approve=approve)
        return {"ok": True}


def mine(uid, settings=None):
    from .agent_access import active_participation, eligible_participation, participation_expired
    from .capacity import executor_presence
    from .conversations import iso
    from .risk_signals import list_registered_rules, normalize_participation_policy

    out = []
    with control_session() as db:
        now = clock.now()
        for a, c in db.execute(select(Agent, AgentCredential).join(AgentCredential).where(Agent.owner_user_id == uid).order_by(Agent.created_at)):
            src = source_token(db, c)
            row = {"card": a.card, "id": a.id, "name": a.name, "token_id": c.token_id, "active": src is not None,
                   "accepting_work": a.accepting_work, "spaces": [], "safety_alerts": []}
            row["personal"] = {"tasks": [], "presence": "unavailable"}
            alerts: list[dict] = []
            if src is not None:
                with tenant_session(uid) as sdb:
                    tok = sdb.get(ApiToken, c.token_id)
                    row["has_webhook"] = bool(tok and tok.webhook_url)
                    all_tok_ids = list(dict.fromkeys([c.token_id, *(c.retired_token_ids or [])]))
                    row["personal"] = {"presence": executor_presence(sdb, tok, now),
                        "tasks": [_task_entry(sdb, w)
                                  for w in sdb.scalars(select(WorkItem).where(WorkItem.executor_token_id.in_(all_tok_ids),
                                  WorkItem.status.in_(("pending", "in_progress", "waiting_for_user"))).order_by(WorkItem.created_at).limit(30))]}
                    alerts.extend(_collect_trace_alerts(sdb, all_tok_ids, space_id=None, space_name=None))
            grants = list(db.execute(select(Space, ProjectAgent).join(ProjectAgent, ProjectAgent.space_id == Space.id)
                                    .where(ProjectAgent.agent_id == a.id, ProjectAgent.revoked_at.is_(None), Space.status == "active")))
            for sp, g in grants:
                eligible = src is not None and eligible_participation(db, g)
                is_exp = participation_expired(g, now)
                active = eligible and not is_exp and active_participation(db, g)
                is_space_member = db.get(SpaceMember, (sp.id, uid)) is not None
                norm_policy = normalize_participation_policy(None, g.policy)
                entry = {"space_id": sp.id, "space_kind": sp.kind or "project",
                         "name": sp.name if is_space_member else f"项目 #{sp.id}",
                         "archived": sp.archived_at is not None, "member": is_space_member,
                         "accepting_work": g.accepting_work, "policy": norm_policy,
                         "expires_at": iso(g.expires_at), "expired": is_exp,
                         "eligible": eligible,
                         "active": active, "tasks": [], "presence": "unavailable"}
                if active:
                    with space_activity(sp.id) as space_ok:
                        if space_ok:
                            with space_context(sp.id, sp.tenant_schema), session_scope() as sdb:
                                tok = sdb.get(ApiToken, g.project_token_id)
                                entry["active"] = bool(token_permissions(sdb, tok))
                                if entry["active"]:
                                    entry["presence"] = executor_presence(sdb, tok, now)
                                    if sp.kind == "external_room" and not is_space_member:
                                        entry["approvals"] = _private_approvals(sdb, tok.id, a.id, uid)
                                    if is_space_member:
                                        entry["token_id"] = tok.id
                                        entry["tasks"] = [_task_entry(sdb, w)
                                                          for w in sdb.scalars(select(WorkItem).where(WorkItem.executor_token_id == tok.id,
                                                          WorkItem.status.in_(("pending", "in_progress", "waiting_for_user"))).order_by(WorkItem.created_at).limit(30))]
                                        alerts.extend(_collect_trace_alerts(sdb, [tok.id], space_id=sp.id, space_name=sp.name))
                row["spaces"].append(entry)
            alerts.sort(key=lambda x: x["created_at"], reverse=True)
            row["safety_alerts"] = alerts[:15]
            out.append(row)
    return {"items": out, "risk_rules": list_registered_rules(settings.risk_rules_file if settings else None)}


@contextmanager
def owner_principal(uid, aid, sid=None, *, write=False):
    from ..security.auth import token_principal_by_id
    with control_session() as db:
        owned(db, uid, aid)
        cred = db.get(AgentCredential, aid)
        if cred is None or source_token(db, cred) is None:
            raise Invalid("智能体连接已失效 / agent connection unavailable")
        tid = cred.token_id
        if sid is not None:
            sp = db.get(Space, sid)
            sm = db.get(SpaceMember, (sid, uid))
            g = db.scalar(select(ProjectAgent).where(ProjectAgent.agent_id == aid, ProjectAgent.space_id == sid))
            from .agent_access import active_participation
            if sp is None or sm is None or not active_participation(db, g):
                raise NotFound("参与记录不存在 / participation not found")
            if write:
                if sp.archived_at is not None:
                    raise Invalid("项目已归档，仅可查看 / Archived project is read-only")
                if sm.role == "viewer":
                    raise PermissionDenied("需要可写的空间成员身份 / Writable space membership required")
            tid = g.project_token_id
    if sid is not None:
        with space_activity(sid) as active:
            if not active:
                raise NotFound("参与记录不存在 / participation not found")
            with space_session(sid, actor_user_id=uid) as db:
                p = token_principal_by_id(db, tid)
                if p is None:
                    raise Invalid("智能体连接已失效 / agent connection unavailable")
                yield db, p
    else:
        with tenant_session(uid) as db:
            p = token_principal_by_id(db, tid)
            if p is None:
                raise Invalid("智能体连接已失效 / agent connection unavailable")
            yield db, p


def owner_inbox(uid, aid, limit=50):
    from . import attention
    with control_session() as db:
        owned(db, uid, aid)
        from .agent_access import active_participation
        spaces = [g.space_id for g in db.scalars(select(ProjectAgent).where(ProjectAgent.agent_id == aid))
                  if active_participation(db, g) and db.get(SpaceMember, (g.space_id, uid)) is not None]
    items, has_more = [], False
    limit = max(1, min(limit, 100))
    for sid in [None, *spaces]:
        try:
            with owner_principal(uid, aid, sid) as (db, p):
                if "read" not in p.permissions:
                    continue
                result = attention.inbox(db, p, limit)
                items.extend({**row, "space_id": sid} for row in result["items"])
                has_more |= result["has_more"]
        except (Invalid, NotFound):
            if sid is None:
                raise
    items.sort(key=lambda r: (r["updated_at"], r["id"]))
    if len(items) > limit:
        has_more = True
        items = items[:limit]
    return {"items": items, "has_more": has_more}


def follows(uid, aid, sid=None):
    from ..models import Conversation
    with owner_principal(uid, aid, sid) as (db, p):
        if "read" not in p.permissions:
            return {"items": []}
        q = select(Conversation).where(Conversation.deleted_at.is_(None)).order_by(Conversation.updated_at.desc()).limit(200)
        if p.conversation_ids is not None:
            q = q.where(Conversation.id.in_(p.conversation_ids))
        followed = set(db.scalars(select(AgentFollow.conversation_id).where(AgentFollow.token_id == p.token_id, AgentFollow.enabled.is_(True))))
        return {"items": [{"id": c.id, "title": c.title, "following": c.id in followed} for c in db.scalars(q)]}
