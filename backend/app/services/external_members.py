"""External members own a separate tenant. No membership in the source space is implied."""
from datetime import timedelta

from sqlalchemy import func, select

from .. import clock
from ..db import control_session, space_schema_for, space_session
from ..models import (Agent, AgentCredential, ExternalMember, ProjectAgent, Space, SpaceMember,
                      new_tenant_key)
from ..security import create_api_token
from . import spaces
from .agent_access import direct_participation, participation_expired
from .conversations import Invalid, NotFound, iso
from .organizations import source_connections, source_token


def _group_grants(db, group_id, *, issuer=None, tokens=None, agent_id=None, activated=False):
    """Resolve only direct grants from the original group, never from another room."""
    if not group_id or tokens is not None and not tokens:
        return []
    query = (select(ProjectAgent, Agent, SpaceMember).select_from(ProjectAgent)
             .join(Space, Space.id == ProjectAgent.space_id)
             .join(Agent, Agent.id == ProjectAgent.agent_id)
             .join(SpaceMember, (SpaceMember.space_id == Space.id) & (SpaceMember.user_id == Agent.owner_user_id))
             .where(Space.id == group_id, Space.kind == "external_group", Space.status == "active",
                    Space.archived_at.is_(None), ProjectAgent.revoked_at.is_(None),
                    ProjectAgent.organization_agent_id.is_(None), ProjectAgent.accepting_work.is_(True)))
    if issuer is not None:
        query = query.where(ProjectAgent.joined_by_user_id == issuer)
    if tokens is not None:
        query = query.where(ProjectAgent.project_token_id.in_(tokens))
    if agent_id is not None:
        query = query.where(ProjectAgent.agent_id == agent_id)
    # A room has its own lease after activation. Withdrawal still invalidates all copies.
    now = clock.now()
    return [(g, a) for g, a, member in db.execute(query)
            if direct_participation(db, g, a, member) and (activated or not participation_expired(g, now))]


def offered_tokens(db, group_id, uid, *, tokens=None):
    # Freeze the issuer's exact live offers. Resuming a paused agent must not
    # silently add it to an invitation issued while it was unavailable.
    candidates = [(g, a) for g, a in _group_grants(db, group_id, issuer=uid, tokens=tokens) if a.accepting_work]
    connections = source_connections(db, [a.id for _, a in candidates], clock.now())
    return [g.project_token_id for g, a in candidates if a.id in connections]


def live_offers(db, invite):
    if not invite.offered_tokens:
        return []  # Explicit workspace-only invitation.
    live = offered_tokens(db, invite.space_id, invite.created_by_user_id, tokens=invite.offered_tokens)
    if not live:
        raise Invalid("入组码中的智能体已不可用，未占用名额。请联系邀请人恢复共享或提供新码。"
                      " / No invited agents are currently available. No seat was used. Ask for a new code or restored sharing.")
    return live


def withdraw_pending(db, invite):
    # Same lock as activate: whichever operation commits first decides whether
    # this offer was already accepted. Never touch active connections.
    rows = db.scalars(select(ExternalMember).where(ExternalMember.group_id == invite.space_id)
                      .order_by(ExternalMember.room_id).with_for_update())
    for member in rows:
        withdrawn = {tid for tid, iid in member.pending_invites.items() if iid == invite.id}
        if withdrawn:
            member.offered_tokens = [tid for tid in member.offered_tokens if tid not in withdrawn]
            member.pending_invites = {tid: iid for tid, iid in member.pending_invites.items() if tid not in withdrawn}


def accept_external(db, settings, group, invite, uid):
    if settings is None:
        raise Invalid("缺少工作区配置")
    if db.get(SpaceMember, (group.id, uid)):
        raise Invalid("已是共享空间成员，无法通过外部邀请切换身份")
    # The caller holds the source space and invite locks. A repeated scan returns
    # the same private room, without using another slot or changing bot access.
    membership = db.scalar(select(ExternalMember).where(
        ExternalMember.group_id == group.id, ExternalMember.user_id == uid).with_for_update())
    live = live_offers(db, invite)
    additions = set()
    if membership:
        room = db.get(Space, membership.room_id)
        member = db.get(SpaceMember, (membership.room_id, uid))
        if not room or room.status not in ("active", "provisioning") or not member or member.role != "owner":
            raise spaces.SpaceInviteGone("独立工作区暂不可用")
        # Only an invitation generated after a member removed a bot can
        # make that grant eligible for re-consent. Do not spend a seat twice.
        if room.id in invite.claimed_rooms:
            live = []  # Do not restore offers withdrawn since the first claim.
        local = {g.agent_id: g for g in db.scalars(select(ProjectAgent).where(ProjectAgent.space_id == room.id))}
        replacements = set()
        eligible = False
        for tid, aid in db.execute(select(ProjectAgent.project_token_id, ProjectAgent.agent_id).where(
                ProjectAgent.space_id == group.id, ProjectAgent.project_token_id.in_(live),
                ProjectAgent.revoked_at.is_(None))):
            grant = local.get(aid)
            if grant and grant.revoked_at:
                if grant.revoked_at >= invite.created_at:
                    continue
                if grant.project_token_id in membership.activations:
                    replacements.add(grant.project_token_id)
                    additions.add(tid)
            eligible = True
            if tid not in membership.offered_tokens:
                additions.add(tid)
        if live and not eligible:
            raise Invalid("入组码早于你移除智能体的时间，未占用名额。请向邀请人索取新码。"
                          " / You removed the invited agents after this code was issued. No seat was used. Ask for a new code.")
        if additions:
            membership.offered_tokens = list(dict.fromkeys([*membership.offered_tokens, *sorted(additions)]))
            membership.activations = {k: v for k, v in membership.activations.items() if k not in replacements}
            membership.pending_invites = {**membership.pending_invites, **{tid: invite.id for tid in additions}}
    else:
        count = db.scalar(select(func.count()).select_from(ExternalMember).where(ExternalMember.group_id == group.id))
        if count >= group.max_members:
            raise spaces.SpaceFull("外部协作组已满员")
        quota = spaces.effective_default_space_quota(db, settings)
        room = Space(name=group.name, kind="external_room", status="provisioning",
                     tenant_schema="__pending__", tenant_key=new_tenant_key(), created_by_user_id=uid,
                     max_members=spaces.MAX_SPACE_MEMBERS, storage_quota_bytes=quota)
        db.add(room)
        db.flush()
        room.tenant_schema = space_schema_for(room.id)
        db.add(SpaceMember(space_id=room.id, user_id=uid, role="owner"))
        db.add(ExternalMember(room_id=room.id, group_id=group.id, user_id=uid,
                              offered_tokens=live, pending_invites={tid: invite.id for tid in live}))
        db.flush()
        spaces._notify_provisioner(db, room.id)
    # A fresh code is claimed even when it adds no bot. Repeating a
    # multi-seat code never costs a second seat for this workspace. For
    # partially used pre-migration codes we do not know who claimed them:
    # keep the former no-op behavior when no new grant was delivered.
    if room.id not in invite.claimed_rooms and (
        not membership or additions or invite.use_count == len(invite.claimed_rooms)
    ):
        invite.claimed_rooms = [*invite.claimed_rooms, room.id]
        invite.use_count += 1
    result = {"already_member": bool(membership), "space": spaces._space_summary(
        room, role="owner", member_count=spaces._member_count(db, room.id))}
    if room.status == "provisioning":
        result["provision"] = room.tenant_schema
    return result


def _room(db, sid, uid, *, lock=False):
    room = db.get(Space, sid, with_for_update=lock)
    membership = db.get(ExternalMember, sid, with_for_update=lock)
    member = db.get(SpaceMember, (sid, uid))
    if (not room or room.kind != "external_room" or room.status != "active" or room.archived_at
            or not membership or membership.user_id != uid or not member or member.role != "owner"):
        raise NotFound("未找到独立工作区")
    return membership


def activation_sources(db, membership, token_ids):
    offered = set(membership.offered_tokens)
    tokens = {membership.activations.get(tid) for tid in token_ids} & offered
    return {g.project_token_id: g for g, _ in _group_grants(db, membership.group_id, tokens=tokens, activated=True)}


def _delegated_policy(source):
    # A role belongs to one space. Never copy it into a member's private room.
    return {k: v for k, v in source.policy.items() if k != "workspace_role"}


def valid_activation(db, grant, *, sources=None):
    membership = db.get(ExternalMember, grant.space_id)
    if not membership:
        return False
    if sources is None:
        sources = activation_sources(db, membership, [grant.project_token_id])
    source = sources.get(membership.activations.get(grant.project_token_id))
    return bool(source and source.agent_id == grant.agent_id and source.joined_by_user_id == grant.joined_by_user_id
                and _delegated_policy(source) == _delegated_policy(grant))


def _can_activate(membership, grant, source):
    # A policy change on an existing delegation requires fresh consent, not a
    # new seat, trial or executor identity. Its room lease is independent.
    previous = membership.activations.get(grant.project_token_id) if grant else None
    if grant and not grant.revoked_at and previous == source.project_token_id:
        return _delegated_policy(source) != _delegated_policy(grant)
    if participation_expired(source):
        return False
    if grant is None:
        return True
    if grant.revoked_at is not None:
        # Only accept_external can clear a member's removal after a fresh invite.
        return previous is None
    # A provider may have withdrawn and re-shared the same bot. The old binding
    # is unusable. Offer the new, explicitly invited source for confirmation.
    return previous is not None and previous != source.project_token_id


def available(uid, sid):
    with control_session() as db:
        m = _room(db, sid, uid)
        grants = {g.agent_id: g for g in db.scalars(select(ProjectAgent).where(ProjectAgent.space_id == sid))}
        candidates = {g.project_token_id: (g, a) for g, a in _group_grants(db, m.group_id, tokens=m.offered_tokens, activated=True)
                      if a.accepting_work and _can_activate(m, grants.get(a.id), g)}
        connections = source_connections(db, [a.id for _, a in candidates.values()], clock.now())
        items = []
        for tid in m.offered_tokens:
            if tid in candidates:
                source, agent = candidates[tid]
                if agent.id in connections:
                    grant = grants.get(agent.id)
                    items.append({
                        "agent_id": agent.id, "name": agent.name, "offer_expires_at": iso(source.expires_at),
                        "reconnect": grant is not None,
                        "dispatch_mode": (source.policy or {}).get("dispatch_mode", "open"),
                        "policy_changed": bool(grant and m.activations.get(grant.project_token_id) == tid),
                        "expires_at": iso(grant.expires_at) if grant else None,
                        "expired": participation_expired(grant),
                    })
        return {"items": items}


def activate(uid, sid, aid):
    # No browser membership or source credential is copied. An external user
    # explicitly authorizes this bot to see this room, never their personal schema.
    with space_session(sid, actor_user_id=uid) as db:
        agent = db.get(Agent, aid, with_for_update=True)
        m = _room(db, sid, uid, lock=True)
        match = _group_grants(db, m.group_id, agent_id=aid, tokens=m.offered_tokens, activated=True)
        source = match[0][0] if match else None
        cred = db.get(AgentCredential, aid)
        if not agent or not agent.accepting_work or not source or not cred or not source_token(db, cred):
            raise NotFound("智能体不可用")
        grant = db.scalar(select(ProjectAgent).where(
            ProjectAgent.space_id == sid, ProjectAgent.agent_id == aid).with_for_update())
        if not _can_activate(m, grant, source):
            raise Invalid("该智能体已接入或已撤回")
        # The unique (room, agent) row owns the original deadline and redemption
        # history. Only its first connection gets a trial, even after expiry.
        if grant and m.activations.get(grant.project_token_id) == source.project_token_id:
            grant.policy = _delegated_policy(source)
            return {"agent_id": aid, "token_id": grant.project_token_id}
        bindings = dict(m.activations)
        if grant is None:
            expiry = clock.now() + timedelta(days=7)
            grant = ProjectAgent(space_id=sid, agent_id=aid, base_expires_at=expiry, expires_at=expiry)
        else:
            from .agents import retire_project_token
            bindings.pop(grant.project_token_id, None)
            retire_project_token(db, grant)
        tok, _ = create_api_token(db, agent.name, expires_at=grant.expires_at)
        tok.token_hash = "!" + tok.token_hash[1:]
        tok.token_prefix = "org-agent"
        grant.project_token_id = tok.id
        grant.organization_agent_id = grant.revoked_at = None
        grant.accepting_work = True
        grant.joined_by_user_id = agent.owner_user_id
        grant.policy = _delegated_policy(source)
        db.add(grant)
        m.activations = {**bindings, tok.id: source.project_token_id}
        m.pending_invites = {k: v for k, v in m.pending_invites.items() if k != source.project_token_id}
        db.flush()
        return {"agent_id": aid, "token_id": tok.id}
