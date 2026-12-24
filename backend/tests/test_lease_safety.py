"""Lease replay, cross-workspace renewals and executor cancellation regressions."""
from datetime import timedelta
from concurrent.futures import ThreadPoolExecutor
from threading import Barrier
from pathlib import Path
import importlib.util
import sys
import time
import pytest
from app import clock
from app.db import session_scope
from app.models import StewardRun, WorkRun
from .test_recorder import tool
from .test_work import setup
from .test_agent_collaboration import setup as agent_setup, task
from .test_steward import configure


def test_poll_supplies_independent_claim_and_result_arguments(client, anon):
    _, ex, cid, _, _ = setup(client, anon)
    wid = task(client, cid, ex['id'])
    # Two devices sharing one credential must not receive the same lease via replay.
    a, b = [tool(anon, ex, 'list_my_work')['items'][0]['claim_work_item_args'] for _ in range(2)]
    assert a['work_item_id'] == b['work_item_id'] == wid
    assert a['idempotency_key'] != b['idempotency_key']
    assert 'error' in tool(anon, ex, 'claim_work_item', work_item_id=wid)
    assert 'error' in tool(anon, ex, 'claim_work_item', work_item_id=wid, idempotency_key='bad')
    first = tool(anon, ex, 'claim_work_item', **a, fenced=True)
    assert first['attempt'] == 1 and not first['replayed']
    assert 'already in progress' in tool(anon, ex, 'claim_work_item', **b, fenced=True)['error']
    assert 'claim_work_item_args' not in tool(anon, ex, 'list_my_work')['items'][0]
    retry = tool(anon, ex, 'claim_work_item', **a, fenced=True)
    submit = first['submit_work_result_args']
    assert retry['replayed'] and retry['submit_work_result_args'] == submit
    assert submit['run_id'] == first['run_id'] and submit['idempotency_key'] != a['idempotency_key']
    assert 'error' in tool(anon, ex, 'submit_work_result', **submit, summary='完成')
    result = dict(**submit, lease_token=first['lease_token'], summary='完成')
    saved = tool(anon, ex, 'submit_work_result', **result)
    replay = tool(anon, ex, 'submit_work_result', **result)
    assert replay['result_message_id'] == saved['result_message_id']
    assert 'error' in tool(anon, ex, 'submit_work_result', **dict(result, summary='不同内容'))
    assert len(client.get(f'/api/work-items/{wid}').json()['runs']) == 1


def test_poll_offers_fresh_arguments_after_expiry_in_project(client, anon):
    token, _, sid, cid, headers, grant = agent_setup(client)
    wid = task(client, cid, grant['token_id'], headers)
    fake = clock.FakeClock()
    clock.set_clock(fake)
    item = tool(anon, token, 'list_my_work')['items'][0]
    assert item['space_id'] == sid and item['claim_work_item_args']['work_item_id'] == wid
    first = tool(anon, token, 'claim_work_item', **item['claim_work_item_args'], lease_seconds=60)
    fake.advance(seconds=601)
    next_item = tool(anon, token, 'list_my_work')['items'][0]
    assert next_item['current_run']['lease_expired']
    assert next_item['claim_work_item_args'] != item['claim_work_item_args']
    second = tool(anon, token, 'claim_work_item', **next_item['claim_work_item_args'])
    assert second['attempt'] == 2
    assert first['submit_work_result_args']['idempotency_key'] != second['submit_work_result_args']['idempotency_key']


def test_retry_keeps_running_job_lease_valid(client, anon):
    intake, ex, cid, _, _ = setup(client, anon)
    wid = task(client, cid, ex['id'])
    first = tool(anon, ex, 'claim_work_item', work_item_id=wid,
                 idempotency_key='review-claim-retry', fenced=True)
    replay = tool(anon, ex, 'claim_work_item', work_item_id=wid,
                  idempotency_key='review-claim-retry', fenced=True)
    assert replay['run_id'] == first['run_id']
    assert replay['lease_token'] == first['lease_token']
    with session_scope() as db:
        row = db.get(WorkRun, first['run_id'])
        assert row.lease_token_box and first['lease_token'] not in row.lease_token_box
    with ThreadPoolExecutor(3) as pool:
        replies = list(pool.map(lambda _: tool(anon, ex, 'claim_work_item', work_item_id=wid,
                           idempotency_key='review-claim-retry', fenced=True), range(3)))
    assert all(r.get('lease_token') == first['lease_token'] for r in replies)
    response = anon.post(f"/api/work-runs/{first['run_id']}/heartbeat", json={},
                         headers={'Authorization': 'Bearer ' + first['lease_token']})
    assert response.status_code == 200, response.text
    # A capability is neither a general API credential nor a capability for another run.
    for bearer in [None, ex['token'], 'cvl_invalid', 'cvl_zzzzzzzz_' + 'a' * 32]:
        headers = {'Authorization': 'Bearer ' + bearer} if bearer else {}
        assert anon.post(f"/api/work-runs/{first['run_id']}/heartbeat", json={}, headers=headers).status_code == 401
    lease_headers = {'Authorization': 'Bearer ' + first['lease_token']}
    assert client.post(f"/api/work-runs/{first['run_id']}/heartbeat", json={}).status_code == 401
    assert anon.post('/api/work-runs/wr_other/heartbeat', json={}, headers=lease_headers).status_code == 401
    assert anon.get('/api/conversations', headers=lease_headers).status_code == 401
    assert client.delete(f"/api/tokens/{ex['id']}").status_code == 200
    assert anon.post(f"/api/work-runs/{first['run_id']}/heartbeat", json={}, headers=lease_headers).status_code == 401


def test_expired_steward_cannot_revive_over_shared_agent_limit(client, anon):
    token, aid, sid, cid, headers, grant = agent_setup(client)
    personal_cid = token['conversations'][0]['id']
    assignment = configure(client, token, [personal_cid])
    run = tool(anon, token, 'claim_steward_run', assignment_id=assignment['assignment_id'],
               idempotency_key='review-steward-claim')
    assert run.get('claimed'), run
    with session_scope() as db:
        db.get(StewardRun, run['run_id']).lease_expires_at = clock.now() - timedelta(seconds=1)
    wid = task(client, cid, grant['token_id'], headers)
    shared = tool(anon, token, 'claim_work_item', work_item_id=wid, idempotency_key='review-shared-claim')
    assert shared.get('claimed'), shared
    revived = tool(anon, token, 'steward_update_conversation', run_id=run['run_id'],
                   conversation_id=personal_cid, title='Unexpected renewal', expected_title='Personal', reason='test')
    assert 'error' in revived, 'Expired Steward renewed while shared work was active: ' + str(revived)


@pytest.fixture
def helper():
    path = Path(__file__).resolve().parents[2] / 'agent' / 'convault_workspace.py'
    spec = importlib.util.spec_from_file_location('lease_test_helper', path)
    module = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = module
    spec.loader.exec_module(module)
    yield module
    sys.modules.pop(spec.name, None)


def test_heartbeat_stops_after_capacity_refusal(monkeypatch, helper):
    monkeypatch.setattr(helper, '_http', lambda *a, **kw: (400, {
        'detail': "attempt wr_demo's lease expired and cannot be renewed now (limit is 1); stop or wait"
    }))
    assert helper._heartbeat_once('https://review.invalid', 'wr_demo', 'cvl_fake', None) == (False, True, False)


def test_legacy_heartbeat_stops_after_cancellation(monkeypatch, helper):
    class Client:
        def __init__(self, *a, **kw): pass
        def initialize(self): pass
        def call(self, *a, **kw):
            raise helper.HelperError('attempt wr_demo is no longer current')
    monkeypatch.setattr(helper, 'MCPClient', Client)
    assert helper._heartbeat_once('https://review.invalid', 'wr_demo', None, 'fake') == (False, True, False)


@pytest.mark.parametrize('status,body,expected', [
    (200, {'ok': True}, (True, False, False)),
    (200, {'ok': True, 'handoff_requested': True}, (True, False, True)),
    (401, {'detail': 'executor access is no longer active'}, (False, True, False)),
    (403, {'detail': 'Shared agent is busy'}, (False, True, False)),
    (404, {'detail': 'work item not found'}, (False, True, False)),
    (503, {'detail': 'temporarily unavailable'}, (False, False, False)),
    (429, {'detail': 'rate limited'}, (False, False, False)),
    (403, {'not_from_convault': True}, (False, False, False)),
])
def test_heartbeat_classifies_refusals_and_transient_errors(monkeypatch, helper, status, body, expected):
    monkeypatch.setattr(helper, '_http', lambda *a, **kw: (status, body))
    assert helper._heartbeat_once('https://review.invalid', 'wr_demo', 'cvl_fake', None) == expected


def test_steward_renewal_races_shared_claim(client, anon):
    token, aid, sid, cid, headers, grant = agent_setup(client)
    personal_cid = token['conversations'][0]['id']
    assignment = configure(client, token, [personal_cid])
    run = tool(anon, token, 'claim_steward_run', assignment_id=assignment['assignment_id'],
               idempotency_key='renewal-race-steward')
    assert run.get('claimed'), run
    with session_scope() as db:
        db.get(StewardRun, run['run_id']).lease_expires_at = clock.now() - timedelta(seconds=1)
    wid = task(client, cid, grant['token_id'], headers)
    barrier = Barrier(2)
    def renew():
        barrier.wait()
        return tool(anon, token, 'steward_update_conversation', run_id=run['run_id'],
                    conversation_id=personal_cid, title='Renewed', expected_title='Personal', reason='test')
    def claim():
        barrier.wait()
        return tool(anon, token, 'claim_work_item', work_item_id=wid, idempotency_key='renewal-race-work')
    with ThreadPoolExecutor(2) as pool:
        a, b = pool.submit(renew), pool.submit(claim)
        results = [a.result(timeout=15), b.result(timeout=15)]
    assert sum('error' not in r for r in results) == 1, results


def test_cancelled_background_job_that_ignores_sigterm_is_killed(monkeypatch, helper, tmp_path):
    monkeypatch.setenv('CONVAULT_LEASE_TOKEN', 'cvl_fake')
    monkeypatch.setattr(helper, '_heartbeat_once', lambda *a: (False, True, False))
    marker = tmp_path / 'should-not-finish'
    child = ('import signal,time,pathlib; signal.signal(signal.SIGTERM, signal.SIG_IGN); '
             f'time.sleep(25); pathlib.Path({str(marker)!r}).write_text("ran after cancellation")')
    started = time.monotonic()
    result = helper.run_limited([sys.executable, '-c', child], slots=1, slot_dir=str(tmp_path / 'slots'),
               wait=0, mem_mb=None, cpu_seconds=None, threads=1, timeout=None, nice=0,
               heartbeat_run_id='wr_demo', server='https://review.invalid', heartbeat_interval=5)
    assert result['outcome'] == 'attempt_ended' and result['exit_code'] == 125
    assert time.monotonic() - started < 23
    assert not marker.exists()


def test_pre_upgrade_hash_only_run_keeps_original_lease(client, anon):
    _, ex, cid, _, _ = setup(client, anon)
    wid = task(client, cid, ex['id'])
    first = tool(anon, ex, 'claim_work_item', work_item_id=wid, idempotency_key='old-lease-claim', fenced=True)
    with session_scope() as db:
        db.get(WorkRun, first['run_id']).lease_token_box = None
    replay = tool(anon, ex, 'claim_work_item', work_item_id=wid, idempotency_key='old-lease-claim', fenced=True)
    assert 'cannot be replayed' in replay.get('error', ''), replay
    assert tool(anon, ex, 'report_work_progress', run_id=first['run_id'], lease_token=first['lease_token'])['ok']


def test_handoff_request_keeps_job_running_and_signals_it(monkeypatch, helper, tmp_path):
    monkeypatch.setenv('CONVAULT_LEASE_TOKEN', 'cvl_fake')
    monkeypatch.setattr(helper, '_heartbeat_once', lambda *a: (True, False, True))
    child = ('import os,pathlib,time\n'
             'p = pathlib.Path(os.environ["CONVAULT_HANDOFF_FILE"])\n'
             'deadline = time.time() + 20\n'
             'while not p.exists() and time.time() < deadline: time.sleep(0.2)\n'
             'raise SystemExit(0 if p.exists() else 3)')
    result = helper.run_limited([sys.executable, '-c', child], slots=1, slot_dir=str(tmp_path / 'slots'),
               wait=0, mem_mb=None, cpu_seconds=None, threads=1, timeout=None, nice=0,
               heartbeat_run_id='wr_demo', server='https://review.invalid', heartbeat_interval=5)
    assert result['outcome'] == 'finished' and result['exit_code'] == 0, result
    assert result['handoff_requested'] is True


def test_handoff_request_stops_a_job_that_ignores_it(monkeypatch, helper, tmp_path):
    monkeypatch.setenv('CONVAULT_LEASE_TOKEN', 'cvl_fake')
    monkeypatch.setattr(helper, '_heartbeat_once', lambda *a: (True, False, True))
    monkeypatch.setattr(helper, 'HANDOFF_CHECKPOINT_SECONDS', 1.0)
    started = time.monotonic()
    result = helper.run_limited([sys.executable, '-c', 'import time; time.sleep(30)'], slots=1,
               slot_dir=str(tmp_path / 'slots'), wait=0, mem_mb=None, cpu_seconds=None, threads=1, timeout=None,
               nice=0, heartbeat_run_id='wr_demo', server='https://review.invalid', heartbeat_interval=5)
    assert result['outcome'] == 'handoff_requested' and result['exit_code'] == 75, result
    assert time.monotonic() - started < 20


def test_cancel_between_preview_and_claim_creates_no_run(client, anon):
    _, ex, cid, _, _ = setup(client, anon)
    wid = task(client, cid, ex['id'])
    item = tool(anon, ex, 'list_my_work')['items'][0]
    assert client.post(f'/api/work-items/{wid}/cancel', json={'reason': '撤回'}).is_success
    reply = tool(anon, ex, 'claim_work_item', **item['claim_work_item_args'],
                 expected_updated_at=item['updated_at'], fenced=True)
    assert reply['claimed'] is False and reply['reassess'] is True
    assert 'lease_token' not in reply and 'run_id' not in reply
    assert client.get(f'/api/work-items/{wid}').json()['runs'] == []


def test_two_devices_claim_same_preview_once(client, anon):
    _, ex, cid, _, _ = setup(client, anon)
    wid = task(client, cid, ex['id'])
    item = tool(anon, ex, 'list_my_work')['items'][0]
    barrier = Barrier(2)

    def claim(device):
        barrier.wait(timeout=5)
        return tool(anon, ex, 'claim_work_item', work_item_id=wid, idempotency_key=f'claim-device-{device}',
                    expected_updated_at=item['updated_at'], fenced=True)

    with ThreadPoolExecutor(max_workers=2) as pool:
        replies = list(pool.map(claim, (1, 2)))
    winner, = [r for r in replies if r['claimed']]
    other, = [r for r in replies if not r['claimed']]
    assert winner['attempt'] == 1 and winner['lease_token']
    assert other['reassess'] and 'lease_token' not in other and 'run_id' not in other
    assert len(client.get(f'/api/work-items/{wid}').json()['runs']) == 1
