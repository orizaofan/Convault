"""One user-approved participant pool; its coordinator may split this objective once."""
from sqlalchemy import select
from .. import clock
from ..db import session_scope, get_current_tenant
from ..models import WorkItem, WorkRun, User, SpaceMember, Message, IdempotencyRecord
from ..security import add_token_conversation, explicit_conversation_ids, lock_token
from ..security.auth import Principal
from ..security.permissions import PermissionDenied
from ..events import publish_event
from . import work, collaboration, recorder as rec
from .conversations import Invalid

PLANNING_PROMPT = ('\n\n协调要求：根据目标和资料，为每个候选参与者生成一项互补的具体分工，并确定最终成果要求。'
    '调用 submit_collaboration_plan 提交分工，系统会派发并在分支完成后开放汇总任务。'
    '不需要用户逐项填写。只有确实缺少必要信息时才提问。候选参与者见 collaboration.candidates。')


def start(settings, p, *, conversation_id, client_message_id, title, instructions, material_ids,
          executor_token_ids, coordinator_token_id=None, reviewer_user_id=None, grant_private=False, requirement_evidence=None,
          grant_token_ids=None):
    collaboration._human(p)
    if not 2 <= len(executor_token_ids) <= 5 or len(set(executor_token_ids)) != len(executor_token_ids):
        raise Invalid('Choose 2–5 distinct participants')
    coordinator = coordinator_token_id or executor_token_ids[0]
    if coordinator not in executor_token_ids:
        raise Invalid('Coordinator must be one of the selected participants')
    payload = dict(conversation_id=conversation_id, title=title, instructions=instructions, material_ids=material_ids,
        executor_token_ids=executor_token_ids, coordinator_token_id=coordinator, reviewer_user_id=reviewer_user_id,
        user_id=p.user_id)
    # Older clients assigned manually. A recommended participant must already have
    # access when we lock it, even if a different participant needs a new grant.
    grants = set(executor_token_ids if grant_token_ids is None else grant_token_ids)
    if grant_token_ids is not None:
        if not grants.issubset(executor_token_ids):
            raise Invalid('Only selected participants can receive access')
        payload['grant_token_ids'] = sorted(grants)
        payload['grant_private'] = grant_private
    if requirement_evidence:
        payload["requirement_evidence"] = requirement_evidence
    with session_scope() as db:
        work._prepare_assignment_locks(db, p, executor_token_ids, conversation_id=conversation_id,
                                       client_message_id=client_message_id, grant_access=bool(grants))
        receipt = rec.reserve_web_write(db, client_message_id, 'coordinated_work', payload)
        c = work._conversation(db, None, conversation_id, lock=True)
        if receipt.result_id:
            return {'saved': True, 'replayed': True, **work.overview(db, settings, work._item(db, None, receipt.result_id))}
        reviewer = collaboration._approver(db, p, reviewer_user_id or p.user_id)
        resolved = {}
        for tid in executor_token_ids:
            token = work._resolve_executor(db, tid)
            if token.id != tid:
                raise Invalid('Use participant token IDs')
            resolved[tid] = token
        for tid in sorted(resolved):
            token = work._lock_executor(db, tid, conversation_id, grant_access=tid in grants)
            resolved[tid] = token
            part = work._shared_participation_info(db, tid)
            if part and part['policy']['dispatch_mode'] == 'discuss_only':
                raise Invalid('Participant is now discussion-only')
            if p.space_id is not None or tid not in grants:
                if not rec._in_scope(db, tid, conversation_id):
                    raise PermissionDenied('Participant no longer has access to this conversation')
            elif c.private and c.id not in explicit_conversation_ids(db, token):
                if grant_private:
                    add_token_conversation(db, token, conversation_id)
                else:
                    raise PermissionDenied('Grant private conversation access before selecting this participant')
            elif not rec._in_scope(db, tid, conversation_id):
                add_token_conversation(db, token, conversation_id)
        candidates = [{'token_id': tid, 'name': resolved[tid].name} for tid in executor_token_ids]
        from .agent_cards import attach
        candidates = attach(db, candidates)
        data = work.create(settings, p, conversation_id=conversation_id,
            title=title.strip() or instructions.strip().split('\n')[0][:60], objective=instructions,
            instructions=instructions + PLANNING_PROMPT,
            material_ids=material_ids, executor=coordinator, session=db, grant_private=grant_private,
            grant_access=coordinator in grants, requirement_evidence=requirement_evidence)
        root = db.get(WorkItem, data['work_item']['work_item_id'])
        root.collaboration = dict(planning=True, candidates=candidates, branch_ids=[], omissions=[], confirmations=[],
            creator_user_id=p.user_id, reviewer_user_id=reviewer.id, reviewer_name=reviewer.username,
            objective=instructions, material_ids=material_ids)
        receipt.result_id = root.id
        db.flush()
        return {'saved': True, 'replayed': False, **work.overview(db, settings, root)}


def submit(settings, p, *, run_id, branches, summary_instructions, idempotency_key, lease_token=None):
    payload = dict(run_id=run_id, branches=branches, summary_instructions=summary_instructions)
    op = 'submit_collaboration_plan'
    def found(db, tok, wid, replayed):
        return {'saved': True, 'replayed': replayed, **work.overview(db, settings, work._item(db, tok, wid))}
    def replay(db):
        tok = work._executor(db, p)
        wid = rec._replay(db, tok, rec._check_key(idempotency_key), op, rec._digest(op, payload))
        if not wid:
            raise Invalid('Earlier planning request did not finish; retry it')
        return found(db, tok, wid, True)
    def write(db):
        # Pin the whole participant set BEFORE caller, item, run and conversation locks.
        # Read columns only: the locked path below must not reuse a stale ORM root/run.
        locked_participants = None
        if db.get(IdempotencyRecord, (p.token_id, rec._check_key(idempotency_key))) is None:
            seed = db.execute(select(WorkItem.conversation_id, WorkItem.collaboration)
                .join(WorkRun, WorkRun.work_item_id == WorkItem.id)
                .where(WorkRun.id == run_id, WorkRun.executor_token_id == p.token_id)).first()
            if seed is None or not p.allows(seed.conversation_id):
                raise PermissionDenied('Planning attempt unavailable')
            locked_participants = {c['token_id'] for c in (seed.collaboration or {}).get('candidates', [])}
            for tid in sorted(locked_participants | {p.token_id}):
                lock_token(db, tid, shared=True)
        tok = work._executor(db, p)
        key, digest = rec._check_key(idempotency_key), rec._digest(op, payload)
        previous = rec._replay(db, tok, key, op, digest)
        if previous:
            return found(db, tok, previous, True)
        work._lock_run_item_first(db, tok, run_id)
        previous = rec._replay(db, tok, key, op, digest)
        if previous:
            return found(db, tok, previous, True)
        tok, run, root = work._current(db, p, run_id, lease_token=lease_token)
        cfg = root.collaboration or {}
        if not cfg.get('planning') or cfg.get('result_id') or run.lease_expires_at <= clock.now():
            raise Invalid('Only a live, user-assigned planning attempt can allocate this collaboration')
        if not isinstance(branches, list) or any(not isinstance(b, dict) for b in branches):
            raise Invalid('Each branch must be an object with executor_token_id, title and instructions')
        ids = [b.get('executor_token_id') for b in branches]
        allowed = {c['token_id'] for c in cfg['candidates']}
        if locked_participants is not None and allowed != locked_participants:
            raise Invalid('Participant pool changed; retry the planning request')
        if set(ids) != allowed or len(ids) != len(allowed):
            raise PermissionDenied('Use exactly the user-selected participants, one branch each')
        if not summary_instructions.strip() or len(summary_instructions) > 10000:
            raise Invalid('Final deliverable requirements must be 1–10000 characters')
        for b in branches:
            if not isinstance(b.get('title'), str) or not b['title'].strip() or len(b['title']) > 200:
                raise Invalid('Each branch needs a title (1–200 characters)')
            if not isinstance(b.get('instructions'), str) or not b['instructions'].strip() or len(b['instructions']) > 10000:
                raise Invalid('Each branch needs instructions (1–10000 characters)')
        work._conversation(db, tok, root.conversation_id, lock=True)
        inputs = list(db.scalars(select(Message).where(Message.work_item_id == root.id,
            Message.work['kind'].astext.in_(work.INPUT_KINDS)).order_by(Message.seq)))
        if any(m.seq > run.inputs_seen_seq for m in inputs):
            raise Invalid('New user input arrived; call report_work_progress and incorporate it before dispatch')
        objective = '\n\n'.join(m.text.removesuffix(PLANNING_PROMPT) for m in inputs)[:8000]
        raw_material_ids = list(dict.fromkeys(ref['id'] for m in inputs for ref in (m.work or {}).get('refs', [])))
        material_ids = []
        for mid in raw_material_ids:
            if len(material_ids) >= work.MAX_MATERIALS:
                break
            if work._source_ok(db, root, mid):
                material_ids.append(mid)
        ctx = get_current_tenant()
        uid = cfg['creator_user_id']
        user = db.get(User, uid)
        member = db.get(SpaceMember, (ctx.space_id, uid)) if ctx.is_space else None
        if (not user or user.status != 'active' or user.disabled_at
                or (ctx.is_space and (not member or member.role == 'viewer')) or (not ctx.is_space and ctx.user_id != uid)):
            raise PermissionDenied('The assigning user no longer has permission to allocate work')
        # Delegation never re-grants access revoked after the initial user selection.
        for tid in sorted(allowed):
            if tid != tok.id:
                lock_token(db, tid, shared=True)
            if not rec._in_scope(db, tid, root.conversation_id):
                raise PermissionDenied('A participant has lost conversation access; ask the user to update the plan')
        owner = Principal(kind='user', user_id=uid, username=user.username, role=user.role,
                          space_id=ctx.space_id, space_role=member.role if member else None)
        requirement_evidence = {ref['id']: ref['requirement_evidence'] for m in inputs
                                for ref in (m.work or {}).get('refs', [])
                                if ref['id'] in material_ids and ref.get('requirement_evidence')}
        result = collaboration.create(settings, owner, conversation_id=root.conversation_id,
            client_message_id='coord:' + root.id, title=root.title, instructions=objective,
            material_ids=material_ids, branches=branches, summary_executor_token_id=tok.id,
            summary_instructions=summary_instructions, reviewer_user_id=cfg['reviewer_user_id'], session=db,
            requirement_evidence=requirement_evidence, grant_access=False, caller_token_id=tok.id)
        final_id = result['work_item']['work_item_id']
        final = db.get(WorkItem, final_id)
        final.collaboration = {**final.collaboration, 'planner_work_item_id':root.id, 'planner_token_id':tok.id}
        plan_text = '已分配协作任务：\n' + '\n'.join(f"- {b['title']}：{b['instructions']}" for b in branches)
        message = work._post(db, settings, root, tok, 'result', plan_text[:settings.recorder_max_note_chars], run_id=run.id)
        run.inputs_through_seq = max((m.seq for m in inputs), default=0)
        run.status='completed'; run.finished_at=clock.now(); run.result_message_id=message.id
        root.status='completed'; root.current_run_id=None; root.handoff_request=None; root.next_step=None; root.latest_result_message_id=message.id
        root.collaboration={**cfg, 'result_id':final_id}
        work._event(root, 'collaboration_planned', {'kind':'token', 'token_id':tok.id}, summary_work_item_id=final_id)
        rec._remember(db, tok, key, op, digest, final_id)
        publish_event(db, 'work', root.conversation_id, work_item_id=root.id, action='collaboration_planned')
        db.flush()
        return found(db, tok, final_id, False)
    return rec._idempotent(write, replay)
