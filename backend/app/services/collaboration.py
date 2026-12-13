"""Human-planned parallel work, dependent synthesis and versioned acceptance."""
from __future__ import annotations

import hashlib
import json
from contextlib import nullcontext
from sqlalchemy import select

from .. import clock
from ..db import session_scope
from ..events import publish_event
from ..models import Attachment, Message, SpaceMember, User, WorkItem, WorkLink, WorkRun
from ..security.permissions import PermissionDenied
from . import work, work_links
from .conversations import Invalid, iso
from .recorder import reserve_web_write


def _human(p):
    if p.kind != 'user' or p.space_role == 'viewer':
        raise PermissionDenied('Only writable workspace members can manage collaboration')


def _approver(db, p, uid):
    user = db.get(User, uid)
    if not user or user.status != 'active' or user.disabled_at:
        raise Invalid('确认人不可用 / reviewer unavailable')
    if p.space_id is None:
        if uid != p.user_id:
            raise PermissionDenied('Personal results can only be confirmed by their owner')
    else:
        member = db.get(SpaceMember, (p.space_id, uid))
        if not member or member.role == 'viewer':
            raise Invalid('确认人须为当前空间的可写成员 / reviewer must be a writable member')
    return user


def _summary(db, w):
    candidate = w if w.collaboration else db.get(WorkItem, w.parallel_group_id) if w.parallel_group_id else None
    if w.parallel_group_id and not (candidate and candidate.collaboration):
        candidate = db.scalar(select(WorkItem).where(
            WorkItem.conversation_id == w.conversation_id,
            WorkItem.collaboration['group_id'].astext == w.parallel_group_id))
    if candidate and candidate.collaboration and candidate.collaboration.get('result_id'):
        candidate = db.get(WorkItem, candidate.collaboration['result_id'])
    return candidate if candidate and candidate.collaboration and candidate.conversation_id == w.conversation_id else None


def evidence(db, w):
    result = db.get(Message, w.latest_result_message_id) if w.latest_result_message_id else None
    run = db.scalar(select(WorkRun).where(WorkRun.work_item_id == w.id,
        WorkRun.result_message_id == w.latest_result_message_id)) if result else None
    basis = work_links.run_basis(db, run) if run else []
    input_messages = list(db.scalars(select(Message).where(
        Message.work_item_id == w.id, Message.work['kind'].astext.in_(work.INPUT_KINDS)).order_by(Message.seq)))
    inputs = [[m.id, work_links.fingerprint(m)] for m in input_messages]
    material_ids = sorted({ref['id'] for m in input_messages for ref in (m.work or {}).get('refs', [])})
    materials = []
    for mid in material_ids:
        if mid.startswith('att_'):
            a = db.get(Attachment, mid)
            materials.append([mid, [a.sha256, a.status] if a else None])
        else:
            materials.append([mid, work_links.fingerprint(db.get(Message, mid))])
    # Include current dependency fingerprints, so a stale page cannot approve changed source material.
    current = work_links.snapshot(db, w)
    payload = [w.latest_result_message_id, work_links.fingerprint(result), inputs, materials,
               basis, current, (w.collaboration or {}).get('omissions', [])]
    digest = hashlib.sha256(json.dumps(payload, sort_keys=True, default=str).encode()).hexdigest()
    # Blocked dependencies prevent a first claim, but only an existing
    # synthesis can become outdated. Keep the dependency snapshot in the digest.
    stale = bool(w.latest_result_message_id) and (
        any(x['stale'] for x in basis) or any(x['blocked'] for x in current)
    )
    return digest, stale, basis


def describe(db, w, p=None):
    final = _summary(db, w)
    if final is None:
        return None
    cfg = final.collaboration
    digest, stale, basis = evidence(db, final)
    stale = stale or bool(final.latest_result_message_id and cfg.get('result_evidence') and cfg['result_evidence'] != digest)
    records = cfg.get('confirmations', [])
    accepted = next((x for x in reversed(records) if x['evidence'] == digest and x['user_id'] == cfg['reviewer_user_id']), None)
    result = db.get(Message, final.latest_result_message_id) if final.latest_result_message_id else None
    outstanding = work._outstanding(db, final)
    can_accept = bool(result and final.status == 'completed' and not stale and not outstanding)
    branches = [work.summary(db, branch) for bid in cfg['branch_ids']
                if (branch := db.get(WorkItem, bid)) and branch.conversation_id == w.conversation_id]
    return {
        'planning': bool(cfg.get('planning')), 'candidates': cfg.get('candidates', []),
        'summary_work_item_id': final.id, 'summary_title': final.title,
        'reviewer_user_id': cfg['reviewer_user_id'], 'reviewer_name': cfg['reviewer_name'],
        'can_confirm': bool(p and p.user_id == cfg['reviewer_user_id'] and p.space_role != 'viewer' and can_accept),
        'can_edit': bool(p and p.kind == 'user' and p.space_role != 'viewer'),
        'evidence': digest, 'basis_changed': stale, 'basis': basis,
        'state': 'confirmed' if accepted and can_accept else 'needs_refresh' if stale else
                 'pending_confirmation' if can_accept else 'in_progress',
        'confirmations': records, 'omissions': cfg.get('omissions', []),
        'branches': branches,
        'failed_branch_count': sum(b['status'] == 'failed' for b in branches),
        'missing_branch_count': sum(db.get(WorkItem, bid) is None for bid in cfg['branch_ids']),
        'summary': work.summary(db, final),
    }


def create(settings, p, *, conversation_id, client_message_id, title, instructions, material_ids,
           branches, summary_executor_token_id, summary_instructions, reviewer_user_id=None, session=None,
           grant_private=False, requirement_evidence=None, grant_access=True, caller_token_id=None):
    _human(p)
    uid = reviewer_user_id or p.user_id
    ids = [b['executor_token_id'] for b in branches]
    if len(ids) != len(set(ids)) or not 2 <= len(ids) <= 5:
        raise Invalid('Choose 2–5 distinct executors')
    payload = dict(title=title, instructions=instructions, material_ids=material_ids, branches=branches,
                   summary_executor_token_id=summary_executor_token_id, summary_instructions=summary_instructions,
                   reviewer_user_id=uid, conversation_id=conversation_id, user_id=p.user_id)
    if requirement_evidence:
        payload["requirement_evidence"] = requirement_evidence
    with (nullcontext(session) if session is not None else session_scope()) as db:
        work._prepare_assignment_locks(
            db, p, [summary_executor_token_id, *ids], conversation_id=conversation_id,
            grant_access=grant_access, caller_token_id=caller_token_id, client_message_id=client_message_id,
        )
        receipt = reserve_web_write(db, client_message_id, 'collaboration', payload)
        work._conversation(db, None, conversation_id, lock=True)
        if receipt.result_id:
            return {'saved': True, 'replayed': True, **work.overview(db, settings, work._item(db, None, receipt.result_id))}
        reviewer = _approver(db, p, uid)
        final_data = work.create(settings, p, conversation_id=conversation_id, title=title,
            instructions=summary_instructions, objective=instructions, material_ids=material_ids,
            executor=summary_executor_token_id, session=db, suppress_wake=True, grant_private=grant_private,
            requirement_evidence=requirement_evidence, grant_access=grant_access, caller_token_id=caller_token_id)
        final = db.get(WorkItem, final_data['work_item']['work_item_id'])
        branch_ids = []
        for branch in branches:
            data = work.create(settings, p, conversation_id=conversation_id, title=branch['title'],
                instructions=instructions + '\n\n' + branch['instructions'], objective=instructions,
                material_ids=material_ids, executor=branch['executor_token_id'], session=db,
                grant_private=grant_private, requirement_evidence=requirement_evidence,
                grant_access=grant_access, caller_token_id=caller_token_id)
            item = db.get(WorkItem, data['work_item']['work_item_id'])
            branch_ids.append(item.id)
            # Match ordinary parallel-work: only peer branches share a group.
            # The synthesis remains a separate downstream node with real dependency edges.
            item.parallel_group_id = branch_ids[0]
            db.add(WorkLink(work_item_id=final.id, source_work_item_id=item.id, kind='depends_on'))
        final.collaboration = dict(group_id=branch_ids[0], branch_ids=branch_ids, reviewer_user_id=uid, reviewer_name=reviewer.username,
                                   confirmations=[], omissions=[])
        receipt.result_id = final.id
        db.flush()
        return {'saved': True, 'replayed': False, **work.overview(db, settings, final)}


def wake_ready_dependents(db, source):
    # submit() calls this after _post(): post_message holds the conversation row
    # lock until commit, serializing simultaneous branch completions. Do not add
    # a dependent-item lock here (other operations acquire item before conversation).
    from .webhooks import enqueue_wake
    for final in db.scalars(select(WorkItem).join(WorkLink, WorkLink.work_item_id == WorkItem.id)
            .where(WorkLink.source_work_item_id == source.id, WorkItem.status == 'pending')):
        if final.executor_token_id and not work_links.problem(db, final):
            enqueue_wake(db, final.executor_token_id, 'work_assigned', conversation_id=final.conversation_id,
                         work_item_id=final.id, work_title=final.title)


def _locked_synthesis(db, wid):
    item = work._item(db, None, wid, lock=True)
    result_id = (item.collaboration or {}).get("result_id")
    if result_id:
        final = work._item(db, None, result_id, lock=True)
        if final.conversation_id != item.conversation_id or not final.collaboration:
            raise Invalid("汇总任务不可用 / Synthesis task unavailable")
        return final
    return item


def confirm(settings, p, wid, *, result_message_id, evidence_token):
    _human(p)
    with session_scope() as db:
        w = _locked_synthesis(db, wid)
        work._conversation(db, None, w.conversation_id, lock=True)
        if not w.collaboration or p.user_id != w.collaboration['reviewer_user_id']:
            raise PermissionDenied('Only the designated reviewer can confirm this result')
        _approver(db, p, p.user_id)
        view = describe(db, w, p)
        if result_message_id != w.latest_result_message_id or evidence_token != view['evidence'] or not view['can_confirm']:
            raise Invalid('成果或依据已变化，请刷新后确认 / result or basis changed; refresh first')
        if view['state'] != 'confirmed':
            record = dict(result_message_id=result_message_id, evidence=evidence_token,
                          user_id=p.user_id, name=p.username, at=iso(clock.now()))
            w.collaboration = {**w.collaboration, 'confirmations': [*w.collaboration.get('confirmations', []), record]}
            work._event(w, 'confirmed', {'kind': 'user', 'user_id': p.user_id}, result_message_id=result_message_id)
            w.updated_at = clock.now()
            publish_event(db, 'work', w.conversation_id, work_item_id=w.id, action='confirmed')
            from ..messaging.feishu_notify import work_notice
            work_notice(db, w, 'confirmed', result_message_id + ':' + evidence_token)
        return describe(db, w, p)


def omit(settings, p, wid, *, branch_ids, reason):
    _human(p)
    with session_scope() as db:
        w = _locked_synthesis(db, wid)
        cfg = w.collaboration
        if not cfg or cfg.get('planning') or w.status != 'pending':
            raise Invalid('只能调整尚未领取的汇总任务 / only pending synthesis can change')
        selected = set(branch_ids)
        if not selected or not selected <= set(cfg['branch_ids']) or not reason.strip():
            raise Invalid('请选择分支并填写原因 / select branches and explain why')
        links = list(db.scalars(select(WorkLink).where(WorkLink.work_item_id == w.id)))
        retained = [x for x in links if x.source_work_item_id not in selected]
        if not retained:
            raise Invalid('至少保留一个成果来源 / retain at least one source')
        removed = [x for x in links if x.source_work_item_id in selected]
        if removed:
            for link in removed:
                db.delete(link)
            entries = [dict(work_item_id=x.source_work_item_id, reason=reason.strip(), user_id=p.user_id,
                            at=iso(clock.now())) for x in removed]
            w.collaboration = {**cfg, 'omissions': [*cfg.get('omissions', []), *entries]}
            w.updated_at = clock.now()
            work._event(w, 'partial_synthesis', {'kind': 'user', 'user_id': p.user_id}, omissions=entries)
            db.flush()
            if w.executor_token_id and not work_links.problem(db, w):
                from .webhooks import enqueue_wake
                enqueue_wake(db, w.executor_token_id, 'work_assigned', conversation_id=w.conversation_id,
                             work_item_id=w.id, work_title=w.title)
            publish_event(db, 'work', w.conversation_id, work_item_id=w.id, action='partial_synthesis')
        return describe(db, w, p)


def change_reviewer(settings, p, wid, reviewer_user_id):
    _human(p)
    with session_scope() as db:
        w = _locked_synthesis(db, wid)
        if not w.collaboration:
            raise Invalid('Not a synthesis task')
        reviewer = _approver(db, p, reviewer_user_id)
        if w.collaboration['reviewer_user_id'] != reviewer_user_id:
            w.collaboration = {**w.collaboration, 'reviewer_user_id': reviewer_user_id, 'reviewer_name': reviewer.username}
            work._event(w, 'reviewer_changed', {'kind': 'user', 'user_id': p.user_id}, reviewer_user_id=reviewer_user_id)
            w.updated_at = clock.now()
            publish_event(db, 'work', w.conversation_id, work_item_id=w.id, action='reviewer_changed')
            if w.status == 'completed':
                from ..messaging.feishu_notify import work_notice
                work_notice(db, w, 'review', f'{w.latest_result_message_id}:{reviewer_user_id}:{iso(w.updated_at)}')
        return describe(db, w, p)
