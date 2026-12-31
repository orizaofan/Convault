import pytest
from fastapi.testclient import TestClient
from .conftest import make_token, new_conversation, provision_user, login
from .test_work import EXECUTOR, tool


def setup(client, *, shared=False, reviewer=None):
    headers = {}
    if shared:
        sid = client.post('/api/spaces', json={'name': 'Flow'}).json()['id']
        headers = {'X-Convault-Space': str(sid)}
        cid = client.post('/api/conversations', headers=headers, json={'title': 'Flow'}).json()['id']
        tokens = [client.post('/api/tokens', headers=headers, json={'name': f'ex{i}'}).json() for i in range(3)]
    else:
        cid = new_conversation(client, 'Flow')['id']
        tokens = [make_token(client, f'ex{i}', [], permissions=EXECUTOR) for i in range(3)]
    body = dict(client_message_id='flow-creation', title='Final report', instructions='Shared objective', material_ids=[],
        branches=[dict(executor_token_id=tokens[i]['id'], title=f'Branch {i}', instructions=f'Only perform duty {i}') for i in range(2)],
        summary_executor_token_id=tokens[2]['id'], summary_instructions='Synthesize the source results', reviewer_user_id=reviewer)
    return cid, tokens, headers, body


def deliver(anon, token, wid, key):
    claimed = tool(anon, token, 'claim_work_item', work_item_id=wid, idempotency_key=key+'-claim')
    assert claimed.get('claimed'), claimed
    result = tool(anon, token, 'submit_work_result', run_id=claimed['run_id'], summary='Report '+key,
                  inputs_through_seq=claimed['context']['instructions'][-1]['seq'], idempotency_key=key+'-result')
    assert result.get('result_message_id'), result
    return result


def test_simultaneous_last_branches_wake_synthesis(client, anon, monkeypatch):
    from concurrent.futures import ThreadPoolExecutor
    from threading import Barrier
    from app.services import work, webhooks

    cid, tokens, headers, body = setup(client)
    response = client.post(f'/api/conversations/{cid}/collaborations', json=body).json()
    final_id = response['work_item']['work_item_id']
    branches = response['collaboration']['branches']
    branch_ids = {b['work_item_id'] for b in branches}
    runs = [tool(anon, tokens[i], 'claim_work_item', work_item_id=b['work_item_id'],
                 idempotency_key=f'race-claim-{i}') for i, b in enumerate(branches)]
    assert all(r.get('claimed') for r in runs), runs
    rendezvous = Barrier(2, timeout=10)
    original_post = work._post
    wakes = []

    def post(db, settings, w, token, kind, *args, **kwargs):
        if w.id in branch_ids and kind == 'result':
            rendezvous.wait()  # both transactions hold their own run/item locks
        return original_post(db, settings, w, token, kind, *args, **kwargs)

    def wake(db, token_id, reason, **kwargs):
        if kwargs.get('work_item_id') == final_id:
            wakes.append(reason)

    monkeypatch.setattr(work, '_post', post)
    monkeypatch.setattr(webhooks, 'enqueue_wake', wake)
    with ThreadPoolExecutor(2) as pool:
        results = list(pool.map(lambda i: tool(anon, tokens[i], 'submit_work_result',
            run_id=runs[i]['run_id'], summary=f'Branch {i} finished', idempotency_key=f'race-result-{i}'), range(2)))
    assert all(r.get('saved') for r in results), results
    assert wakes == ['work_assigned']
    assert tool(anon, tokens[2], 'claim_work_item', work_item_id=final_id, idempotency_key='race-summary')['claimed']


def test_old_collaboration_groups_keep_a_separate_synthesis_node(client, anon):
    from app.db import tenant_session
    from app.models import WorkItem
    cid, tokens, headers, body = setup(client)
    response = client.post(f'/api/conversations/{cid}/collaborations', json=body).json()
    final_id = response['work_item']['work_item_id']
    branches = response['collaboration']['branches']
    uid = client.get('/api/auth/me').json()['user_id']
    with tenant_session(uid) as db:
        final = db.get(WorkItem, final_id)
        final.collaboration = {k: v for k, v in final.collaboration.items() if k != 'group_id'}
        for b in branches:
            db.get(WorkItem, b['work_item_id']).parallel_group_id = final_id
    groups = client.get(f'/api/conversations/{cid}/topology').json()['task_groups']
    assert len(groups) == 2
    assert next(g for g in groups if g['is_parallel'])['total_branch_count'] == 2
    assert next(g for g in groups if g['group_id'] == final_id)['links']
    assert client.get(f"/api/work-items/{branches[0]['work_item_id']}/collaboration").json()['summary_work_item_id'] == final_id

    for i, branch in enumerate(branches):
        deliver(anon, tokens[i], branch['work_item_id'], f'legacy-{i}')
    result = deliver(anon, tokens[2], final_id, 'legacy')
    path = f'/api/work-items/{final_id}/collaboration'
    original = client.get(path).json()
    with tenant_session(uid) as db:
        final = db.get(WorkItem, final_id)
        final.collaboration = {k: v for k, v in final.collaboration.items() if k != 'review_sources'}
    legacy = client.get(path).json()
    assert legacy['changes'] == [] and legacy['can_confirm'] and legacy['evidence'] == original['evidence']
    r = client.post(path + '/revision', json=dict(result_message_id=result['result_message_id'],
        evidence_token=legacy['evidence'], client_message_id='legacy-change',
        branch_id=branches[0]['work_item_id'], reason='Update the analysis'))
    assert r.status_code == 200, r.text


@pytest.mark.parametrize('shared', [False, True])
def test_end_to_end_roles_dependencies_acceptance(client, anon, shared):
    cid, ts, headers, body = setup(client, shared=shared)
    path = f'/api/conversations/{cid}/collaborations'
    r = client.post(path, headers=headers, json=body)
    assert r.status_code == 201, r.text
    ov = r.json(); wid = ov['work_item']['work_item_id']
    assert client.post(path, headers=headers, json=body).json()['replayed']
    assert client.post(path, headers=headers, json={**body, 'title': 'Changed'}).status_code == 409
    branches = ov['collaboration']['branches']
    assert len(branches) == 2
    topology = client.get(f'/api/conversations/{cid}/topology', headers=headers).json()
    groups = topology['task_groups']
    group = next(g for g in groups if g['is_parallel'])
    synthesis = next(g for g in groups if g['group_id'] == wid)
    assert group['total_branch_count'] == 2
    assert {b['work_item_id'] for b in group['branches']} == {b['work_item_id'] for b in branches}
    assert synthesis['total_branch_count'] == 1 and not synthesis['is_parallel']
    assert synthesis['links'][0]['source_group_id'] == group['group_id']
    assert synthesis['links'][0]['blocked']
    assert client.get(f"/api/work-items/{branches[0]['work_item_id']}/collaboration", headers=headers).json()['summary_work_item_id'] == wid
    for i, b in enumerate(branches):
        instructions = client.get(f"/api/work-items/{b['work_item_id']}", headers=headers).json()['instructions'][0]['text']
        assert 'Shared objective' in instructions and f'Only perform duty {i}' in instructions
    assert 'error' in tool(anon, ts[2], 'claim_work_item', work_item_id=wid, idempotency_key='too-early')
    for i, b in enumerate(branches):
        deliver(anon, ts[i], b['work_item_id'], f'branch-{i}')
    groups = client.get(f'/api/conversations/{cid}/topology', headers=headers).json()['task_groups']
    assert next(g for g in groups if g['is_parallel'])['completed_branch_count'] == 2
    assert not next(g for g in groups if g['group_id'] == wid)['links'][0]['blocked']
    final = deliver(anon, ts[2], wid, 'final')
    assert len(client.get(f'/api/work-items/{wid}', headers=headers).json()['runs'][-1]['dependency_basis']) == 2
    view_path = f'/api/work-items/{wid}/collaboration'
    view = client.get(view_path, headers=headers).json()
    assert view['state'] == 'pending_confirmation'
    client.post(f'/api/work-items/{wid}/seen', headers=headers, json={'result_message_id': final['result_message_id']})
    assert client.get(view_path, headers=headers).json()['state'] == 'pending_confirmation'
    confirmation = {'result_message_id': final['result_message_id'], 'evidence_token': view['evidence']}
    for _ in range(2):
        r = client.post(f'/api/work-items/{wid}/confirmation', headers=headers, json=confirmation)
        assert r.status_code == 200, r.text
        assert r.json()['state'] == 'confirmed'
        assert len(r.json()['confirmations']) == 1
    # Changing a source invalidates acceptance and rejects stale page actions.
    source_mid = client.get(f"/api/work-items/{branches[0]['work_item_id']}", headers=headers).json()['latest_result']['message_id']
    assert client.patch(f'/api/messages/{source_mid}', headers=headers, json={'text': 'Revised evidence', 'base_revision': 0}).status_code == 200
    changed = client.get(view_path, headers=headers).json()
    assert changed['state'] == 'needs_refresh'
    diff, = changed['changes']
    assert diff['branch_id'] == branches[0]['work_item_id']
    assert diff['before'] == 'Report branch-0' and diff['after'] == 'Revised evidence'
    assert client.post(f'/api/work-items/{wid}/confirmation', headers=headers, json=confirmation).status_code == 400


def test_waiting_for_initial_branches_vs_revising_a_delivered_branch(client, anon):
    cid, ts, _, body = setup(client)
    ov = client.post(f'/api/conversations/{cid}/collaborations', json=body).json()
    wid = ov['work_item']['work_item_id']
    path = f'/api/work-items/{wid}/collaboration'
    initial = ov['collaboration']
    assert initial['state'] == 'in_progress' and not initial['basis_changed']
    assert not initial['can_confirm']
    branches = initial['branches']
    for i, b in enumerate(branches):
        deliver(anon, ts[i], b['work_item_id'], f'branch-{i}')
    deliver(anon, ts[2], wid, 'first-summary')
    before = client.get(path).json()
    assert before['state'] == 'pending_confirmation' and before['can_confirm']
    branch = branches[0]['work_item_id']
    assert client.post(f'/api/work-items/{branch}/continue', json={'text': 'Revise source'}).status_code == 200
    changed = client.get(path).json()
    assert changed['state'] == 'needs_refresh' and changed['basis_changed']
    assert not changed['can_confirm']
    deliver(anon, ts[0], branch, 'revised-source')
    assert client.get(path).json()['state'] == 'needs_refresh'
    assert client.post(f'/api/work-items/{wid}/continue', json={'text': 'Update synthesis'}).status_code == 200
    deliver(anon, ts[2], wid, 'new-summary')
    updated = client.get(path).json()
    assert updated['state'] == 'pending_confirmation' and not updated['basis_changed']
    assert updated['can_confirm'] and updated['evidence'] != before['evidence']


def test_partial_synthesis_is_explicit_and_keeps_branches(client, anon):
    cid, ts, h, body = setup(client)
    ov = client.post(f'/api/conversations/{cid}/collaborations', json=body).json()
    wid = ov['work_item']['work_item_id']; branches = ov['collaboration']['branches']
    path = f'/api/work-items/{wid}/collaboration/omit'
    assert client.post(path, json={'branch_ids':[b['work_item_id'] for b in branches], 'reason':'skip all'}).status_code == 400
    deliver(anon, ts[0], branches[0]['work_item_id'], 'branch')
    r = client.post(path, json={'branch_ids':[branches[1]['work_item_id']], 'reason':'Second branch unavailable'})
    assert r.status_code == 200, r.text
    assert r.json()['omissions'][0]['reason'] == 'Second branch unavailable'
    assert client.get(f"/api/work-items/{branches[1]['work_item_id']}").json()['work_item']['status'] == 'pending'
    assert client.delete(f"/api/work-items/{wid}/links/does-not-exist").status_code == 400
    final = deliver(anon, ts[2], wid, 'partial')
    assert len(client.get(f'/api/work-items/{wid}').json()['runs'][-1]['dependency_basis']) == 1
    assert client.post(path, json={'branch_ids':[branches[0]['work_item_id']], 'reason':'late change'}).status_code == 400
    view = client.get(f'/api/work-items/{wid}/collaboration').json()
    r = client.post(f'/api/work-items/{wid}/collaboration/revision', json=dict(
        result_message_id=final['result_message_id'], evidence_token=view['evidence'],
        client_message_id='revise-omitted', branch_id=branches[1]['work_item_id'], reason='Update'))
    assert r.status_code == 400 and 'Branch not used' in r.text


def test_atomic_creation_and_personal_reviewer_boundary(client, anon):
    cid, ts, h, body = setup(client)
    path = f'/api/conversations/{cid}/collaborations'
    invalid = {**body, 'branches': [body['branches'][0], {**body['branches'][1], 'executor_token_id':'missing'}]}
    assert client.post(path, json=invalid).status_code == 400
    assert client.get(f'/api/conversations/{cid}/work-items').json()['items'] == []
    assert client.post(path, json={**body, 'reviewer_user_id':999999}).status_code == 400
    assert anon.post(path, json=body).status_code == 401


def test_only_designated_live_member_confirms(client, anon, app, settings):
    uid = provision_user(settings.database_url, 'reviewer', 'reviewer-pass-123')['id']
    reviewer = login(TestClient(app), username='reviewer', password='reviewer-pass-123')
    cid, ts, h, body = setup(client, shared=True, reviewer=uid)
    sid = h['X-Convault-Space']
    assert client.post(f'/api/conversations/{cid}/collaborations', headers=h, json=body).status_code == 400
    assert client.post(f'/api/spaces/{sid}/members', json={'username':'reviewer','role':'member'}).status_code == 201
    r = client.post(f'/api/conversations/{cid}/collaborations', headers=h, json=body)
    assert r.status_code == 201, r.text
    ov = r.json(); wid = ov['work_item']['work_item_id']
    for i,b in enumerate(ov['collaboration']['branches']):
        deliver(anon, ts[i], b['work_item_id'], f'b{i}')
    final = deliver(anon, ts[2], wid, 'final')
    view = reviewer.get(f'/api/work-items/{wid}/collaboration', headers=h).json()
    confirmation = dict(result_message_id=final['result_message_id'], evidence_token=view['evidence'])
    assert client.post(f'/api/work-items/{wid}/confirmation', headers=h, json=confirmation).status_code == 403
    assert reviewer.post(f'/api/work-items/{wid}/confirmation', headers=h, json=confirmation).status_code == 200
    client.patch(f'/api/spaces/{sid}/members/{uid}', json={'role':'viewer'})
    assert reviewer.post(f'/api/work-items/{wid}/confirmation', headers=h, json=confirmation).status_code == 403

    revision = dict(**confirmation, client_message_id='viewer-change', reason='Update')
    assert reviewer.post(f'/api/work-items/{wid}/collaboration/revision', headers=h, json=revision).status_code == 403

    # A departed/demoted reviewer must not block the group indefinitely.
    owner = client.get('/api/auth/me').json()['user_id']
    r = client.post(f'/api/work-items/{wid}/collaboration/reviewer', headers=h, json={'reviewer_user_id': owner})
    assert r.status_code == 200, r.text
    assert r.json()['state'] == 'pending_confirmation'
    assert r.json()['can_confirm']
    assert client.post(f'/api/work-items/{wid}/confirmation', headers=h, json={**confirmation, 'evidence_token': r.json()['evidence']}).status_code == 200


@pytest.mark.parametrize('change', ['result','input','material','removed'])
def test_acceptance_tracks_the_delivered_evidence(client, anon, change):
    from .conftest import send
    cid,ts,h,body=setup(client)
    material=send(client,cid,'Original source')
    body['material_ids']=[material['id']]
    ov=client.post(f'/api/conversations/{cid}/collaborations',json=body).json()
    wid=ov['work_item']['work_item_id']
    for i,b in enumerate(ov['collaboration']['branches']):
        deliver(anon,ts[i],b['work_item_id'],f'b{i}')
    final=deliver(anon,ts[2],wid,'final')
    path=f'/api/work-items/{wid}/collaboration'
    before=client.get(path).json()
    assert before['state']=='pending_confirmation'
    mid=final['result_message_id'] if change=='result' else ov['instructions'][0]['message_id'] if change=='input' else material['id']
    if change == 'removed':
        r = client.delete(f'/api/messages/{mid}')
    else:
        r = client.patch(f'/api/messages/{mid}', json={'text':'Changed after delivery','base_revision':0})
    assert r.status_code==200,r.text
    view = client.get(path).json()
    assert view['state'] == 'needs_refresh'
    if change == 'removed':
        assert view['changes'] == [dict(kind='material', branch_id=None, removed=True)]
        from app.db import tenant_session
        from app.models import WorkItem
        with tenant_session(client.get('/api/auth/me').json()['user_id']) as db:
            assert db.get(WorkItem, wid).collaboration['review_sources'][mid]['text'] is None
    else:
        assert view['changes'][0]['after'] == 'Changed after delivery'
    assert client.post(f'/api/work-items/{wid}/confirmation',json={'result_message_id':final['result_message_id'],'evidence_token':before['evidence']}).status_code==400


@pytest.mark.parametrize('branch_only', [True, False])
def test_review_correction_and_targeted_revision(client, anon, branch_only):
    from .conftest import send
    cid, tokens, _, body = setup(client)
    source = send(client, cid, '上传成功 188/200')
    body['material_ids'] = [source['id']]
    ov = client.post(f'/api/conversations/{cid}/collaborations', json=body).json()
    wid = ov['work_item']['work_item_id']
    path = f'/api/work-items/{wid}'
    branches = [b['work_item_id'] for b in ov['collaboration']['branches']]
    for i, bid in enumerate(branches):
        deliver(anon, tokens[i], bid, f'pass-{i}')
    first = deliver(anon, tokens[2], wid, 'original')
    original = client.get(path+'/collaboration').json()
    target = branches[0] if branch_only else None
    request = dict(client_message_id='review-fix', result_message_id=first['result_message_id'],
                   evidence_token=original['evidence'], branch_id=target, reason='核对更正后的成功率')
    assert client.patch('/api/messages/'+source['id'], json={'text':'上传成功 198/200','base_revision':0}).is_success
    updated = client.get(path+'/collaboration').json()
    assert updated['state'] == 'needs_refresh' and not updated['can_confirm']
    change, = updated['changes']
    assert change['before'] == '上传成功 188/200' and change['after'] == '上传成功 198/200'
    assert change['seq'] == source['seq'] and change['kind'] == 'material'
    endpoint = path + '/collaboration/revision'
    assert client.post(endpoint, json=request).status_code == 400
    request['evidence_token'] = updated['evidence']
    assert client.post(endpoint, json={**request, 'branch_id': wid}).status_code == 400
    untouched = client.get('/api/work-items/'+branches[1]).json()['latest_result']['message_id']
    for _ in range(2):
        r = client.post(endpoint, json=request)
        assert r.status_code == 200, r.text
        view = r.json()
        assert view['revision_request']['reason'] == request['reason']
        assert not view['can_confirm'] and view['summary']['status'] == 'pending'
        assert [b['status'] for b in view['branches']] == ['pending' if branch_only else 'completed', 'completed']
    assert client.post(endpoint, json={**request, 'reason':'different'}).status_code == 409
    assert len(client.get(path).json()['instructions']) == 2
    if branch_only:
        assert len(client.get('/api/work-items/'+target).json()['instructions']) == 2
        assert 'error' in tool(anon, tokens[2], 'claim_work_item', work_item_id=wid, idempotency_key='early-claim')
        deliver(anon, tokens[0], target, 'revision')
    deliver(anon, tokens[2], wid, 'refreshed')
    latest = client.get(path+'/collaboration').json()
    assert latest['can_confirm'] and not latest['changes']
    assert latest['revision_request']['reason'] == request['reason']
    assert client.get('/api/work-items/'+branches[1]).json()['latest_result']['message_id'] == untouched
    assert client.post(path+'/confirmation', json={'result_message_id':first['result_message_id'],
                       'evidence_token':original['evidence']}).status_code == 400


@pytest.mark.parametrize('removed', [False, True])
def test_source_corrected_while_synthesizing(client, anon, removed):
    from .conftest import send
    cid, tokens, _, body = setup(client)
    source = send(client, cid, '188/200')
    body['material_ids'] = [source['id']]
    ov = client.post(f'/api/conversations/{cid}/collaborations', json=body).json()
    wid = ov['work_item']['work_item_id']
    for i, b in enumerate(ov['collaboration']['branches']):
        deliver(anon, tokens[i], b['work_item_id'], f'branch{i}')
    claim = tool(anon, tokens[2], 'claim_work_item', work_item_id=wid, idempotency_key='claim-summary')
    if removed:
        assert client.delete('/api/messages/'+source['id']).is_success
    else:
        assert client.patch('/api/messages/'+source['id'], json={'text':'198/200','base_revision':0}).is_success
    result = tool(anon, tokens[2], 'submit_work_result', run_id=claim['run_id'], summary='188/200', idempotency_key='submit-summary')
    assert result.get('result_message_id'), result
    view = client.get(f'/api/work-items/{wid}/collaboration').json()
    assert not view['can_confirm']
    if removed:
        assert view['changes'] == [dict(kind='material', branch_id=None, removed=True)]
    else:
        assert view['changes'][0]['before'] == '188/200'


def test_review_does_not_restore_redacted_forward_text(client, anon):
    from .conftest import send
    from .test_forwards import fwd

    cid, tokens, _, body = setup(client)
    original = send(client, new_conversation(client, 'Source')['id'], 'discard this text')
    forwarded = fwd(client, [original['id']], cid)
    body['material_ids'] = [forwarded['id']]
    ov = client.post(f'/api/conversations/{cid}/collaborations', json=body).json()
    wid = ov['work_item']['work_item_id']
    for i, b in enumerate(ov['collaboration']['branches']):
        deliver(anon, tokens[i], b['work_item_id'], f'branch{i}')
    deliver(anon, tokens[2], wid, 'summary')
    assert client.delete('/api/messages/'+original['id']).is_success
    view = client.get(f'/api/work-items/{wid}/collaboration').json()
    assert view['state'] == 'needs_refresh' and 'discard this text' not in str(view)
    diff, = view['changes']
    assert diff['seq'] == forwarded['seq'] and 'before' not in diff


@pytest.mark.parametrize('shared', [False, True])
def test_synthesis_guides_current_branch_files_without_changing_evidence(client, anon, shared):
    from .test_recorder import upload_file

    cid, (a, b, reviewer), headers, body = setup(client, shared=shared)
    group = client.post(f'/api/conversations/{cid}/collaborations', headers=headers, json=body).json()
    wid = group['work_item']['work_item_id']
    first, second = [br['work_item_id'] for br in group['collaboration']['branches']]
    branch = tool(anon, a, 'claim_work_item', work_item_id=first, idempotency_key='claim-branch')
    assert 'guidance' not in branch['context']['collaboration']
    up, _ = upload_file(anon, a, cid, 'counts.csv', b'available\n824\n', 'upload-counts')
    result = tool(anon, a, 'submit_work_result', run_id=branch['run_id'], summary='Counts',
                  upload_ids=[up], idempotency_key='submit-counts')
    deliver(anon, b, second, 'rules')
    claim = tool(anon, reviewer, 'claim_work_item', work_item_id=wid, context_mode='focused',
                 idempotency_key='claim-synthesis')
    ctx = claim['context']
    assert 'runs' not in ctx and 'collaboration.state' in ctx['collaboration']['guidance']

    def source(context):
        return next(x for x in context['current_run']['dependency_basis'] if x['source_work_item_id'] == first)

    entry = source(ctx)
    assert entry['current_result_id'] == result['result_message_id']
    file, = entry['files']
    aid = result['files'][0]['attachment_id']
    assert file['read_tool'] == 'read_attachment' and file['attachment_id'] == aid
    assert tool(anon, reviewer, file['read_tool'], attachment_id=aid)['text'].strip() == 'available\n824'
    card = tool(anon, reviewer, 'get_work_item', **claim['focus_args'])
    assert 'read_attachment' in card['focus']['synthesis']
    assert 'files' not in source(tool(anon, a, 'get_work_item', work_item_id=wid))
    replay = tool(anon, reviewer, 'claim_work_item', work_item_id=wid, idempotency_key='claim-synthesis')
    assert replay['replayed'] and source(replay['context']) == entry
    assert 'error' in tool(anon, reviewer, 'read_work_attachment', run_id=claim['run_id'],
                           lease_token=claim['lease_token'], attachment_id=aid)
    assert source(tool(anon, reviewer, 'get_work_item', work_item_id=wid)) == entry
    assert 'files' not in source(client.get(f'/api/work-items/{wid}', headers=headers).json())
    mid = result['result_message_id']
    assert client.patch(f'/api/messages/{mid}', headers=headers,
                        json={'text': 'Changed', 'base_revision': 0}).status_code == 200
    changed = source(tool(anon, reviewer, 'get_work_item', work_item_id=wid))
    assert changed['stale'] and 'files' not in changed
