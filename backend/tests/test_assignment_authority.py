"""Assignments must coexist with MCP writers and honor authority changes before locking."""
from concurrent.futures import ThreadPoolExecutor
from datetime import timedelta
from threading import Event

import pytest

from app import clock
from app.db import tenant_session
from app.services import recorder, work
from app.security import lock_token
from .test_collaboration_flow import setup as collaboration_setup
from .test_requirement_regressions import setup
from .test_recorder import tool


@pytest.mark.parametrize('shared,change', [
    (False, 'revoke'), (True, 'revoke'), (False, 'permissions'),
    (False, 'expiry'), (False, 'scope'),
])
def test_assignment_rechecks_authority_after_lock(client, monkeypatch, shared, change):
    headers = {}
    if shared:
        cid, tokens, headers, _ = collaboration_setup(client, shared=True)
        token = tokens[0]
    else:
        cid, _, token = setup(client)
    resolved, resume = Event(), Event()
    original = work.lock_token

    def hold_before_lock(db, token_id, **kwargs):
        resolved.set()
        assert resume.wait(15)
        return original(db, token_id, **kwargs)

    before = client.get(f'/api/conversations/{cid}/messages', headers=headers).json()['items']
    monkeypatch.setattr(work, 'lock_token', hold_before_lock)
    with ThreadPoolExecutor(1) as pool:
        pending = pool.submit(client.post, f'/api/conversations/{cid}/work-items', headers=headers, json={
            'title': 'Race assignment', 'instructions': 'Work', 'executor_token_id': token['id']})
        try:
            assert resolved.wait(10)
            if change == 'revoke':
                changed = client.delete(f"/api/tokens/{token['id']}", headers=headers)
            elif change == 'permissions':
                changed = client.put(f"/api/tokens/{token['id']}/permissions", json={
                    'permissions': ['read'], 'base_permissions': token['permissions']})
            elif change == 'scope':
                changed = client.put(f"/api/tokens/{token['id']}/conversations", json={'conversation_ids': []})
            else:
                with tenant_session(client.get('/api/auth/me').json()['user_id']) as db:
                    lock_token(db, token['id']).expires_at = clock.now() - timedelta(seconds=1)
                changed = None
            if changed is not None:
                assert changed.status_code == 200, changed.text
        finally:
            resume.set()
        response = pending.result(timeout=20)
    assert response.status_code == 403, response.text
    assert client.get(f'/api/conversations/{cid}/work-items', headers=headers).json()['items'] == []
    assert client.get(f'/api/conversations/{cid}/messages', headers=headers).json()['items'] == before


@pytest.mark.parametrize('shared', [False, True])
@pytest.mark.parametrize('mode', ['work-items', 'parallel-work', 'collaborations', 'coordinated-work', 'continue'])
def test_human_assignment_and_mcp_append_both_commit(client, anon, monkeypatch, shared, mode):
    cid, tokens, headers, _ = collaboration_setup(client, shared=shared)
    if not shared:
        for token in tokens:
            response = client.put(f"/api/tokens/{token['id']}/conversations", json={'conversation_ids': [cid]})
            assert response.status_code == 200, response.text
    body = {'client_message_id': 'mixed-race', 'title': 'Mixed race', 'instructions': 'Work'}
    endpoint = f'/api/conversations/{cid}/{mode}'
    expected_count = 1
    if mode in ('work-items', 'continue'):
        body['executor_token_id'] = tokens[0]['id']
    elif mode in ('parallel-work', 'coordinated-work'):
        body['executor_token_ids'] = [t['id'] for t in tokens[:2]]
        expected_count = 2 if mode == 'parallel-work' else 1
    else:
        body.update(branches=[{'executor_token_id': t['id'], 'title': 'Branch', 'instructions': 'Independent work'}
                              for t in tokens[:2]],
                    summary_executor_token_id=tokens[0]['id'], summary_instructions='Summarize')
        expected_count = 3
    if mode == 'continue':
        created = client.post(f'/api/conversations/{cid}/work-items', headers=headers, json=body)
        assert created.status_code == 201, created.text
        endpoint = f"/api/work-items/{created.json()['work_item']['work_item_id']}/continue"
        body = {'text': 'Follow-up requirements', 'executor_token_id': tokens[0]['id']}
    assignment_started, token_locked, release_writer = Event(), Event(), Event()
    original_lock, original_token = work.lock_token, recorder.writer_token

    def mark_assignment(db, tid, **kwargs):
        assignment_started.set()
        return original_lock(db, tid, **kwargs)

    def signal_bot_token(*args, **kwargs):
        result = original_token(*args, **kwargs)
        token_locked.set()
        assert release_writer.wait(15)
        return result

    monkeypatch.setattr(work, 'lock_token', mark_assignment)
    monkeypatch.setattr(recorder, 'writer_token', signal_bot_token)
    with ThreadPoolExecutor(2) as pool:
        bot = pool.submit(tool, anon, tokens[0], 'append_message', conversation_id=cid,
                          text='Concurrent bot response', idempotency_key='mixed-append')
        try:
            assert token_locked.wait(10)
            human = pool.submit(client.post, endpoint, headers=headers, json=body)
            assert assignment_started.wait(10)
        finally:
            release_writer.set()
        response, message = human.result(timeout=20), bot.result(timeout=20)
    assert response.status_code in (200, 201), response.text
    assert message.get('saved'), message
    assert len(client.get(f'/api/conversations/{cid}/work-items', headers=headers).json()['items']) == expected_count
    messages = client.get(f'/api/conversations/{cid}/messages', headers=headers).json()['items']
    assert sum(m['text'] == 'Concurrent bot response' for m in messages) == 1
