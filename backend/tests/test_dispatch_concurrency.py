"""Confirmed requirements and existing-authority delegation remain safe under concurrency."""
from concurrent.futures import ThreadPoolExecutor
from threading import Barrier, Event, local

import pytest
from sqlalchemy import text
from sqlalchemy.exc import OperationalError

from app.db import tenant_session
from app.models import Message
from app.security import lock_token
from app.services import collaboration_planning, requirements
from .test_collaboration_flow import setup as collaboration_setup
from .test_collaboration_planning import plan_body, start
from .test_requirement_regressions import setup, manual, confirm
from .test_work import tool


def _brief(client, cid, mid):
    return next(m for m in client.get(f'/api/conversations/{cid}/messages').json()['items'] if m['id'] == mid)


@pytest.mark.parametrize('kind', ['follow_up', 'answer'])
def test_input_commits_before_concurrent_brief_revision(client, monkeypatch, kind):
    cid, source, tok = setup(client)
    brief = confirm(client, manual(client, cid, source, 'race-brief'))
    created = client.post(f'/api/conversations/{cid}/work-items', json={
        'title': 'Existing task', 'instructions': 'Work', 'executor_token_id': tok['id']})
    assert created.status_code == 201, created.text
    wid = created.json()['work_item']['work_item_id']
    validated, resume, revising, revised = (Event() for _ in range(4))
    validate, get_conversation = requirements.validate_dispatch, requirements.get_conversation

    def hold_after_validation(db, refs, expected):
        validate(db, refs, expected)
        validated.set()
        assert resume.wait(15), 'input test barrier timed out'

    def revision_lock(*args, **kwargs):
        revising.set()
        return get_conversation(*args, **kwargs)

    def revise():
        try:
            return client.put(f"/api/messages/{brief['id']}/requirement-brief", json={
                'bump_version': True, 'objective': 'New v2 objective', 'publish': True})
        finally:
            revised.set()

    body = {'kind': kind, 'text': 'Execute selected v1', 'material_ids': [brief['id']],
            'requirement_evidence': {brief['id']: brief['requirement_brief']['evidence']}}
    with monkeypatch.context() as patch:
        patch.setattr(requirements, 'validate_dispatch', hold_after_validation)
        patch.setattr(requirements, 'get_conversation', revision_lock)
        with ThreadPoolExecutor(2) as pool:
            pending = pool.submit(client.post, f'/api/work-items/{wid}/inputs', json=body)
            try:
                assert validated.wait(10)
                revision = pool.submit(revise)
                assert revising.wait(10)
                assert not revised.wait(0.5), 'brief revision bypassed the in-flight input transaction'
            finally:
                resume.set()
            result, changed = pending.result(timeout=15), revision.result(timeout=15)
    assert result.status_code == 201, result.text
    assert changed.status_code == 200, changed.text
    current = confirm(client, changed.json())['requirement_brief']
    assert current['version'] == 2
    with tenant_session(client.get('/api/auth/me').json()['user_id']) as db:
        refs = db.get(Message, result.json()['message']['id']).work['refs']
    assert refs[0]['requirement_version'] == 1
    # Once v2 wins, a NEW request with the old evidence must save nothing.
    before = client.get(f'/api/conversations/{cid}/messages').json()['items']
    stale = client.post(f'/api/work-items/{wid}/inputs', json=body)
    assert stale.status_code == 409, stale.text
    assert client.get(f'/api/conversations/{cid}/messages').json()['items'] == before


def test_dispatch_backlink_preserves_derived_confirmation(client):
    cid, source, tok = setup(client)
    first = confirm(client, manual(client, cid, source, 'basis'))
    second = confirm(client, manual(client, cid, first, 'derived'))

    def dispatch(brief):
        return client.post(f'/api/conversations/{cid}/work-items', json={
            'title': 'Task', 'instructions': 'Use confirmed requirements', 'executor_token_id': tok['id'],
            'material_ids': [brief['id']],
            'requirement_evidence': {brief['id']: brief['requirement_brief']['evidence']}})

    result = dispatch(first)
    assert result.status_code == 201, result.text
    latest = _brief(client, cid, first['id'])
    assert latest['text'] == first['text']
    assert latest['text_revision'] == first['text_revision']
    assert result.json()['work_item']['work_item_id'] in latest['requirement_brief']['dispatched_work_item_ids']
    derived = dispatch(second)
    assert derived.status_code == 201, derived.text
    # Real source edits must continue to invalidate the derived confirmation.
    changed = client.put(f"/api/messages/{first['id']}/requirement-brief", json={
        'bump_version': True, 'objective': 'New source requirements', 'publish': True})
    assert changed.status_code == 200, changed.text
    confirm(client, changed.json())
    assert dispatch(second).status_code == 409


@pytest.mark.parametrize('shared', [False, True])
def test_reciprocal_coordinators_submit_without_deadlock(client, anon, monkeypatch, shared):
    cid, tokens, headers, _ = collaboration_setup(client, shared=shared)
    other = client.post('/api/conversations', headers=headers, json={'title': 'Second plan'})
    assert other.status_code == 201, other.text
    cids = [cid, other.json()['id']]
    runs = []
    for i, conversation_id in enumerate(cids):
        response = client.post(f'/api/conversations/{conversation_id}/coordinated-work', headers=headers, json={
            'client_message_id': f'parallel-plan-{i}', 'instructions': 'Split work',
            'executor_token_ids': [t['id'] for t in tokens[:2]], 'coordinator_token_id': tokens[i]['id']})
        assert response.status_code == 201, response.text
        run = tool(anon, tokens[i], 'claim_work_item', work_item_id=response.json()['work_item']['work_item_id'],
                   idempotency_key=f'parallel-claim-{i}')
        assert run.get('claimed'), run
        runs.append(run)
    barrier, state = Barrier(2, timeout=10), local()
    original = collaboration_planning.lock_token

    def simultaneous_lock(db, tid, **kwargs):
        if not getattr(state, 'entered', False):
            state.entered = True
            barrier.wait()  # both planners enter participant authority locking together
        return original(db, tid, **kwargs)

    with monkeypatch.context() as patch:
        patch.setattr(collaboration_planning, 'lock_token', simultaneous_lock)
        with ThreadPoolExecutor(2) as pool:
            results = list(pool.map(lambda i: tool(anon, tokens[i], 'submit_collaboration_plan',
                                                   **plan_body(tokens, runs[i])), range(2)))
    assert all(r.get('saved') for r in results), results
    for i, conversation_id in enumerate(cids):
        replay = tool(anon, tokens[i], 'submit_collaboration_plan', **plan_body(tokens, runs[i]))
        assert replay.get('replayed'), replay
        assert len(client.get(f'/api/conversations/{conversation_id}/work-items', headers=headers).json()['items']) == 4


def test_planning_authority_lock_still_fences_revocation(client, anon, monkeypatch):
    cid, tokens, _, _, root = start(client)
    run = tool(anon, tokens[0], 'claim_work_item', work_item_id=root['work_item']['work_item_id'],
               idempotency_key='fenced-plan-claim')
    assert run.get('claimed'), run
    locked, resume = Event(), Event()
    original = collaboration_planning.lock_token

    def hold_peer_authority(db, tid, **kwargs):
        token = original(db, tid, **kwargs)
        if tid == tokens[1]['id']:
            locked.set()
            assert resume.wait(15)
        return token

    uid = client.get('/api/auth/me').json()['user_id']
    monkeypatch.setattr(collaboration_planning, 'lock_token', hold_peer_authority)
    with ThreadPoolExecutor(1) as pool:
        pending = pool.submit(tool, anon, tokens[0], 'submit_collaboration_plan', **plan_body(tokens, run))
        try:
            assert locked.wait(10)
            with pytest.raises(OperationalError) as blocked, tenant_session(uid) as db:
                db.execute(text("SET LOCAL lock_timeout = '200ms'"))
                lock_token(db, tokens[1]['id'])
            assert blocked.value.orig.sqlstate == '55P03'
        finally:
            resume.set()
        result = pending.result(timeout=15)
    assert result.get('saved'), result
    # The scope editor is unblocked after the plan commits.
    response = client.put(f"/api/tokens/{tokens[1]['id']}/conversations", json={'conversation_ids': []})
    assert response.status_code == 200, response.text
