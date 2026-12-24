"""Regression coverage for permission withdrawal and graceful handoff boundaries."""
from datetime import timedelta

import pytest

from app import clock
from app.services import work
from .conftest import make_token, new_conversation
from .test_recorder import tool

PERMS = ['read', 'append_messages', 'upload_attachments', 'execute_work']


def setup_switch(client, anon):
    cid = new_conversation(client, 'Handoff review')['id']
    old = make_token(client, 'old device', [], permissions=PERMS)
    new = make_token(client, 'new device', [], permissions=PERMS)
    result = client.post(f'/api/conversations/{cid}/work-items', json={
        'title': 'handoff task', 'instructions': 'complete task', 'executor_token_id': old['id']})
    assert result.status_code == 201, result.text
    wid = result.json()['work_item']['work_item_id']
    claim = tool(anon, old, 'claim_work_item', work_item_id=wid, idempotency_key='claim-old', fenced=True)
    assert claim.get('claimed'), claim
    switch = client.post(f'/api/work-items/{wid}/handoff-request', json={
        'executor_token_id': new['id'], 'grace_seconds': 60})
    assert switch.status_code == 200, switch.text
    assert not switch.json()['switched_immediately']
    return cid, wid, old, new, claim


def test_single_view_can_pick_up_an_overdue_handoff(client, anon, monkeypatch):
    _, wid, old, new, receipt = setup_switch(client, anon)
    assert not tool(anon, new, "list_my_work", view="single")["items"]
    later = clock.now() + timedelta(seconds=61)
    monkeypatch.setattr(clock, "now", lambda: later)
    offer, = tool(anon, new, "list_my_work", view="single")["items"]
    assert offer["work_item_id"] == wid
    resumed = tool(anon, new, "claim_work_item", **offer["claim_work_item_args"])
    assert resumed["claimed"] and resumed["context"]["focus"]["attention"] == "current_attempt"
    assert "error" in tool(anon, old, "get_work_item", view="page", work_item_id=wid,
                           expected_run_id=receipt["run_id"])


@pytest.mark.parametrize('completion', ['release', 'timeout', 'question'])
def test_pending_handoff_does_not_restore_withdrawn_scope(client, anon, monkeypatch, completion):
    cid, wid, old, new, claim = setup_switch(client, anon)
    withdrawn = client.delete(f"/api/tokens/{new['id']}/conversations/{cid}")
    assert withdrawn.status_code == 200, withdrawn.text
    headers = {'Authorization': f"Bearer {new['token']}"}
    assert anon.get(f'/api/conversations/{cid}', headers=headers).status_code == 404
    if completion == 'release':
        release = tool(anon, old, 'release_work_item', run_id=claim['run_id'],
                       lease_token=claim['lease_token'], idempotency_key='release-old')
        assert release.get('released'), release
    elif completion == 'question':
        asked = tool(anon, old, 'request_user_input', run_id=claim['run_id'],
                     lease_token=claim['lease_token'], idempotency_key='ask-old-device', question='Which format?')
        assert asked.get('saved'), asked
    else:
        later = clock.now() + timedelta(seconds=61)
        monkeypatch.setattr(clock, 'now', lambda: later)
        from app.db import session_scope
        with session_scope() as db:
            assert work.settle_due_handoffs(db) == 1
    assert anon.get(f'/api/conversations/{cid}', headers=headers).status_code == 404, 'handoff silently re-granted withdrawn scope'
    # And the item becomes unassigned rather than bouncing back onto `old` to be re-claimed!
    item = client.get(f'/api/work-items/{wid}').json()['work_item']
    assert item['executor'] is None
    assert tool(anon, old, 'list_my_work')['items'] == []


def test_http_heartbeat_does_not_fence_unfenced_run_or_leak_inputs(client, anon):
    cid = new_conversation(client, 'Unfenced heartbeat')['id']
    ex = make_token(client, 'runner', [], permissions=PERMS)
    wid = client.post(f'/api/conversations/{cid}/work-items', json={
        'title': 'hb test', 'instructions': 'initial', 'executor_token_id': ex['id']}).json()['work_item']['work_item_id']
    claim = tool(anon, ex, 'claim_work_item', work_item_id=wid, idempotency_key='cl-unfenced', fenced=False)
    run_id, raw_lease = claim['run_id'], claim['lease_token']
    inp = client.post(f'/api/work-items/{wid}/inputs', json={'kind': 'follow_up', 'text': 'secret follow-up'}).json()

    hb = anon.post(f'/api/work-runs/{run_id}/heartbeat', headers={'Authorization': f'Bearer {raw_lease}'}, json={'lease_seconds': 300})
    assert hb.status_code == 200, hb.text
    assert 'new_inputs' not in hb.json()
    assert 'secret follow-up' not in hb.text

    # Unfenced MCP caller can still report progress without passing lease_token, and inputs_seen_seq was not prematurely advanced.
    bad_ack = tool(anon, ex, 'report_work_progress', run_id=run_id, inputs_through_seq=inp['seq'])
    assert 'between' in bad_ack.get('error', ''), bad_ack
    prog = tool(anon, ex, 'report_work_progress', run_id=run_id, note='still unfenced')
    assert [x['seq'] for x in prog['new_inputs']] == [inp['seq']]


@pytest.mark.parametrize('action', ['submit_work_result', 'request_user_input'])
def test_deadline_is_enforced_inside_write_transaction(client, anon, monkeypatch, action):
    now = clock.now()
    monkeypatch.setattr(clock, 'now', lambda: now)
    cid, wid, old, new, claim = setup_switch(client, anon)
    preflight = work._enforce_unexpired_handoff

    def deadline_passes_after_preflight(*args, **kwargs):
        nonlocal now
        preflight(*args, **kwargs)
        now += timedelta(seconds=61)

    monkeypatch.setattr(work, '_enforce_unexpired_handoff', deadline_passes_after_preflight)
    args = {'summary': 'late result'} if action == 'submit_work_result' else {'question': 'late question?'}
    result = tool(anon, old, action, run_id=claim['run_id'], lease_token=claim['lease_token'],
                  idempotency_key='late-write', **args)
    assert 'no longer current' in result.get('error', ''), result
    messages = client.get(f'/api/conversations/{cid}/messages').json()['items']
    assert len(messages) == 1  # Only the original task instruction, no late writes.
    item = client.get(f'/api/work-items/{wid}').json()['work_item']
    assert item['executor']['token_id'] == new['id']
    assert item['status'] == 'pending'


def test_question_during_grace_preserves_requested_successor(client, anon, monkeypatch):
    cid, wid, old, new, claim = setup_switch(client, anon)
    from app.services import webhooks
    wakes = []
    monkeypatch.setattr(webhooks, 'enqueue_wake', lambda db, tid, event, **kwargs: wakes.append((tid, event)))
    question = tool(anon, old, 'request_user_input', run_id=claim['run_id'],
                    lease_token=claim['lease_token'], idempotency_key='question', question='Which output format?')
    assert question.get('saved'), question
    item = client.get(f'/api/work-items/{wid}').json()['work_item']
    assert item['executor']['token_id'] == new['id']
    assert item['status'] == 'waiting_for_user'
    assert wakes == []  # Do not wake the successor until the user's answer arrives.
    assert tool(anon, new, 'list_my_work')['items'] == []
    answer = client.post(f'/api/work-items/{wid}/inputs', json={
        'kind': 'answer', 'text': 'Use PDF', 'question_id': question['message_id']})
    assert answer.status_code == 201, answer.text
    assert wakes == [(new['id'], 'work_answered')]
    assert tool(anon, old, 'list_my_work')['items'] == []
    resumed = tool(anon, new, 'claim_work_item', work_item_id=wid, idempotency_key='claim-new', fenced=True)
    assert resumed.get('claimed'), resumed
    assert resumed['attempt'] == 2


@pytest.mark.parametrize('action', ['write_handoff_note', 'release_work_item'])
def test_other_old_run_writes_are_fenced_after_deadline(client, anon, monkeypatch, action):
    cid, wid, old, new, claim = setup_switch(client, anon)
    later = clock.now() + timedelta(seconds=61)
    monkeypatch.setattr(clock, 'now', lambda: later)
    kwargs = {'idempotency_key': 'late-release'} if action == 'release_work_item' else {}
    result = tool(anon, old, action, run_id=claim['run_id'], lease_token=claim['lease_token'],
                  git={'repo': 'acme/project', 'commit': 'abcdef123'}, **kwargs)
    assert 'no longer current' in result.get('error', ''), result


def test_decline_replay_succeeds_after_task_reassigned(client, anon):
    cid = client.post('/api/conversations', json={'title': 'Decline Replay'}).json()['id']
    perms = ['read', 'append_messages', 'upload_attachments', 'execute_work']
    first = make_token(client, 'First Executor', [cid], permissions=perms)
    second = make_token(client, 'Second Executor', [cid], permissions=perms)
    wid = client.post(f'/api/conversations/{cid}/work-items', json={
        'title': 'Needs GPU', 'instructions': 'Train model', 'executor_token_id': first['id'],
    }).json()['work_item']['work_item_id']
    d1 = tool(anon, first, 'decline_work_item', work_item_id=wid, reason='No GPU here', idempotency_key='decline-replay-1')
    assert d1.get('saved') is True and d1.get('replayed') is False, d1
    reassign = client.post(f'/api/work-items/{wid}/continue', json={'executor_token_id': second['id']})
    assert reassign.status_code == 200, reassign.text
    d2 = tool(anon, first, 'decline_work_item', work_item_id=wid, reason='No GPU here', idempotency_key='decline-replay-1')
    assert d2.get('saved') is True and d2.get('replayed') is True, d2


def test_repeated_handoff_request_keeps_original_deadline(client, anon, monkeypatch):
    cid, wid, old, new, claim = setup_switch(client, anon)
    first = client.get(f'/api/work-items/{wid}').json()['work_item']['handoff_request']['deadline_at']
    later = clock.now() + timedelta(seconds=30)
    monkeypatch.setattr(clock, 'now', lambda: later)
    again = client.post(f'/api/work-items/{wid}/handoff-request', json={
        'executor_token_id': new['id'], 'grace_seconds': 600})
    assert again.status_code == 200, again.text
    assert again.json()['work_item']['handoff_request']['deadline_at'] == first
