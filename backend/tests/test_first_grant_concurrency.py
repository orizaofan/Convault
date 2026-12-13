"""First grants acquire tokens before conversations, including reciprocal MCP managers."""
from concurrent.futures import ThreadPoolExecutor
from threading import Event

import pytest

from app.services import handoff, recorder, schedules, work
from .conftest import make_token, new_conversation
from .test_recorder import tool

MODES = ['work-items', 'parallel-work', 'collaborations', 'coordinated-work',
         'continue', 'handoff-request', 'grant', 'schedules', 'mcp']
PERMISSIONS = ['read', 'execute_work', 'append_messages', 'manage_work']


def _body(tokens, i, mode):
    body = {'client_message_id': f'first-grant-{i}', 'title': 'First grant task', 'instructions': 'Work'}
    if mode in ('parallel-work', 'coordinated-work'):
        body['executor_token_ids'] = [t['id'] for t in tokens]
    elif mode == 'collaborations':
        body.update(branches=[{'executor_token_id': t['id'], 'title': 'Branch', 'instructions': 'Independent work'}
                              for t in tokens], summary_executor_token_id=tokens[i]['id'],
                    summary_instructions='Summarize')
    else:
        body['executor_token_id'] = tokens[1-i]['id']
    if mode == 'schedules':
        body.update(kind='interval', interval_minutes=60)
    return body


@pytest.mark.parametrize('mode', MODES)
def test_cross_conversation_first_grants_and_writes_all_commit(client, anon, monkeypatch, mode):
    cids = [new_conversation(client, f'First grant {i}')['id'] for i in range(2)]
    tokens = [make_token(client, f'Agent {i}', [cid], permissions=PERMISSIONS) for i, cid in enumerate(cids)]
    wids = []
    if mode in ('continue', 'handoff-request'):
        for i, cid in enumerate(cids):
            response = client.post(f'/api/conversations/{cid}/work-items', json={
                'title': 'Existing task', 'instructions': 'Work', 'executor_token_id': tokens[i]['id']})
            assert response.status_code == 201, response.text
            wids.append(response.json()['work_item']['work_item_id'])
    writers_ready, assignments_ready = [Event(), Event()], [Event(), Event()]
    release_writers = Event()
    original_writer, original_lock = recorder.writer_token, work.lock_token
    token_ids = [t['id'] for t in tokens]

    def hold_writer(db, tid, permission, **kwargs):
        token = original_writer(db, tid, permission, **kwargs)
        if permission == 'append_messages':
            writers_ready[token_ids.index(tid)].set()
            assert release_writers.wait(30)
        return token

    def mark_assignment(db, tid, **kwargs):
        if not kwargs.get('shared', False):
            assignments_ready[token_ids.index(tid)].set()
        return original_lock(db, tid, **kwargs)

    monkeypatch.setattr(recorder, 'writer_token', hold_writer)
    for module in (work, handoff, schedules):
        monkeypatch.setattr(module, 'lock_token', mark_assignment)

    def assign(i):
        if mode == 'mcp':
            result = tool(anon, tokens[i], 'create_work_item', conversation_id=cids[i],
                          title='First grant task', instructions='Work', executor=tokens[1-i]['id'],
                          idempotency_key=f'mcp-first-grant-{i}')
            assert result.get('saved'), result
            return
        if mode == 'grant':
            response = client.put(f"/api/tokens/{tokens[1-i]['id']}/conversations/{cids[i]}")
        elif mode in ('continue', 'handoff-request'):
            response = client.post(f'/api/work-items/{wids[i]}/{mode}', json={
                'executor_token_id': tokens[1-i]['id'], **({'text': 'Continue here'} if mode == 'continue' else {})})
        else:
            response = client.post(f'/api/conversations/{cids[i]}/{mode}', json=_body(tokens, i, mode))
        assert response.status_code in (200, 201), response.text

    with ThreadPoolExecutor(4) as pool:
        notes = [pool.submit(tool, anon, tokens[i], 'append_message', conversation_id=cids[i],
                             text='Agent response', idempotency_key=f'first-grant-note-{i}') for i in range(2)]
        try:
            assert all(e.wait(10) for e in writers_ready)
            assignments = [pool.submit(assign, i) for i in range(2)]
            assert all(e.wait(10) for e in assignments_ready)
        finally:
            # On the old code, both web requests already held conversation locks here:
            # releasing these writers then produced a four-transaction deadlock.
            release_writers.set()
        for pending in assignments:
            pending.result(timeout=30)
        for pending in notes:
            result = pending.result(timeout=30)
            assert result.get('saved'), result
    for i, cid in enumerate(cids):
        response = anon.get(f'/api/conversations/{cid}', headers={'Authorization': f"Bearer {tokens[1-i]['token']}"})
        assert response.status_code == 200, response.text
        count = 2 if mode == 'parallel-work' else 3 if mode == 'collaborations' else 0 if mode in ('grant', 'schedules') else 1
        assert len(client.get(f'/api/conversations/{cid}/work-items').json()['items']) == count


@pytest.mark.parametrize('mode', ['work-items', 'parallel-work', 'collaborations', 'coordinated-work', 'mcp'])
def test_first_grant_receipt_replays_after_executor_revocation(client, anon, mode):
    cid = new_conversation(client, 'Replay grant')['id']
    tokens = [make_token(client, f'Agent {i}', [cid] if i == 0 else [], permissions=PERMISSIONS) for i in range(2)]
    body = _body(tokens, 0, mode)

    def submit():
        if mode == 'mcp':
            return tool(anon, tokens[0], 'create_work_item', conversation_id=cid, title='First grant task',
                        instructions='Work', executor=tokens[1]['id'], idempotency_key='first-grant-replay')
        response = client.post(f'/api/conversations/{cid}/{mode}', json=body)
        assert response.status_code == 201, response.text
        return response.json()

    first = submit()
    assert first.get('saved'), first
    revoked = client.delete(f"/api/tokens/{tokens[1]['id']}")
    assert revoked.status_code == 200, revoked.text
    replay = submit()
    assert replay.get('replayed'), replay
    assert replay['work_item']['work_item_id'] == first['work_item']['work_item_id']
