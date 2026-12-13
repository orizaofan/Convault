"""Regression coverage for brief synthesis, discovery, and confirmed dispatch fencing."""
import pytest
from .conftest import new_conversation, send, make_token, upload
from .test_recorder import tool


def setup(client):
    cid = new_conversation(client, 'Requirement acceptance')['id']
    msg = send(client, cid, 'Latest requirements')
    tok = make_token(client, 'Drafting bot', [cid], permissions=['read', 'execute_work', 'append_messages'])
    return cid, msg, tok


def create(client, cid, msg, key, **extra):
    r = client.post(f'/api/conversations/{cid}/requirement-briefs', json={
        'client_message_id': key, 'source_message_ids': [msg['id']], **extra})
    assert r.status_code == 201, r.text
    return r.json()


def manual(client, cid, msg, key, **extra):
    return create(client, cid, msg, key, draft={'title':'Brief', 'objective':'Version one goal',
        'requirements':['Build a text export'], **extra})


def confirm(client, brief):
    r = client.post(f"/api/messages/{brief['id']}/requirement-brief/respond", json={
        'decision':'confirmed', 'expected_evidence':brief['requirement_brief']['evidence']})
    assert r.status_code == 200, r.text
    assert r.json()['requirement_brief']['status'] == 'locked'
    return r.json()


def test_normal_confirmation_revision_and_attachment_dispatch(client):
    cid, msg, tok = setup(client)
    att = upload(client, cid, 'requirements.txt', b'Acceptance requirements')
    msg = send(client, cid, 'Requirements file', [att['id']])
    brief = confirm(client, manual(client, cid, msg, 'normal'))
    r = client.post(f'/api/conversations/{cid}/work-items', json={
        'title':'Confirmed task', 'instructions':'Do version one',
        'material_ids':[brief['id'],att['id']], 'executor_token_id':tok['id'],
        'requirement_evidence':{brief['id']:brief['requirement_brief']['evidence']}})
    assert r.status_code == 201, r.text
    r = client.put(f"/api/messages/{brief['id']}/requirement-brief",json={
        'bump_version':True, 'objective':'Version two goal', 'publish':True})
    assert r.status_code == 200, r.text
    assert r.json()['requirement_brief']['version'] == 2
    stale = client.post(f"/api/messages/{brief['id']}/requirement-brief/respond",json={
        'decision':'confirmed','expected_evidence':brief['requirement_brief']['evidence']})
    assert stale.status_code >= 400, stale.text


def test_resummarize_rejects_late_previous_response(client, anon):
    cid, msg, tok = setup(client)
    brief = create(client,cid,msg,'stale-draft',summarizer_token_id=tok['id'])
    pending = tool(anon,tok,'list_my_work')
    assert brief['id'] in str(pending), pending
    r = client.put(f"/api/messages/{brief['id']}/requirement-brief",json={
        'resummarize':True, 'bump_version':True, 'hint':'Cancel old idea. Use the NEW requirements', 'publish':True})
    assert r.status_code == 200, r.text
    late = tool(anon,tok,'submit_requirement_brief_draft',message_id=brief['id'],
        request_id=brief['requirement_brief']['summarizer']['request_id'],
        title='OBSOLETE response',objective='OLD requirements',requirements=['OLD idea'])
    assert 'request' in late.get('error', ''), late
    current_request = r.json()['requirement_brief']['summarizer']['request_id']
    assert current_request != brief['requirement_brief']['summarizer']['request_id']
    current = tool(anon,tok,'submit_requirement_brief_draft',message_id=brief['id'],
        request_id=current_request, title='NEW response',objective='NEW requirements',requirements=['NEW idea'])
    assert current.get('status') == 'pending_confirmation', current
    assert 'error' in tool(anon,tok,'submit_requirement_brief_draft',message_id=brief['id'],
        request_id=current_request,title='Duplicate',objective='Duplicate',requirements=['Duplicate'])


def test_pending_draft_survives_40_newer_unrelated_briefs(client, anon):
    cid, msg, tok = setup(client)
    brief = create(client,cid,msg,'old-pending',summarizer_token_id=tok['id'])
    before = tool(anon,tok,'list_my_work')
    assert brief['id'] in str(before), before
    for n in range(40):
        manual(client,cid,msg,f'new-draft-{n}',publish=False)
    after = tool(anon,tok,'list_my_work')
    assert brief['id'] in str(after), f'Pending brief disappeared: {after}'


def test_stale_dispatch_draft_rejected_after_brief_revision(client):
    cid, msg, tok = setup(client)
    brief = confirm(client,manual(client,cid,msg,'stale-work'))
    # Browser has already opened a version-one work draft. Another reviewer revises it.
    r = client.put(f"/api/messages/{brief['id']}/requirement-brief",json={
        'bump_version':True, 'objective':'Version TWO goal', 'requirements':['Different new scope'], 'publish':True})
    assert r.status_code == 200, r.text
    confirm(client,r.json())
    stale = client.post(f'/api/conversations/{cid}/work-items',json={
        'title':'Brief (v1)', 'instructions':'OLD version one goal. Execute v1',
        'material_ids':[brief['id']], 'executor_token_id':tok['id'],
        'requirement_evidence':{brief['id']:brief['requirement_brief']['evidence']}})
    assert stale.status_code == 409, f'Stale version-one dispatch accepted against v2: HTTP {stale.status_code}'


@pytest.mark.parametrize('mode', ['work-items', 'parallel-work', 'collaborations', 'coordinated-work'])
def test_dispatch_modes_require_locked_evidence_and_replay_exact_receipt(client, mode):
    cid, msg, tok = setup(client)
    other = make_token(client, 'Peer', [cid], permissions=['read', 'execute_work'])
    brief = manual(client,cid,msg,'mode-brief')
    body = {'client_message_id':'dispatch-mode', 'title':'Confirmed scope', 'instructions':'Do confirmed work',
            'material_ids':[brief['id']]}
    if mode == 'work-items':
        body['executor_token_id'] = tok['id']
    elif mode in ('parallel-work', 'coordinated-work'):
        body['executor_token_ids'] = [tok['id'],other['id']]
    else:
        body.update(branches=[{'executor_token_id':t['id'],'title':'Review','instructions':'Review scope'} for t in (tok,other)],
                    summary_executor_token_id=tok['id'],summary_instructions='Summarize')
    endpoint = f'/api/conversations/{cid}/{mode}'
    assert client.post(endpoint,json=body).status_code == 409
    confirm(client,brief)
    # Missing evidence cannot silently use the newest version.
    assert client.post(endpoint,json=body).status_code == 409
    body['requirement_evidence'] = {brief['id']:'0'*64}
    assert client.post(endpoint,json=body).status_code == 409
    body['requirement_evidence'] = {brief['id']:brief['requirement_brief']['evidence']}
    created = client.post(endpoint,json=body)
    assert created.status_code == 201, created.text
    assert not created.json()['replayed']
    newer = client.put(f"/api/messages/{brief['id']}/requirement-brief",json={
        'bump_version':True,'objective':'Changed scope','publish':True})
    assert newer.status_code == 200, newer.text
    # A retry acknowledges the existing task; a new stale dispatch must fail atomically.
    replayed = client.post(endpoint,json=body)
    assert replayed.status_code == 201 and replayed.json()['replayed'], replayed.text
    body['client_message_id'] = 'another-dispatch'
    assert client.post(endpoint,json=body).status_code == 409


def test_mcp_dispatch_fences_brief_and_preserves_basis(client, anon):
    cid,msg,tok = setup(client)
    manager = make_token(client,'Manager',[cid],permissions=['read','manage_work'])
    brief = confirm(client,manual(client,cid,msg,'mcp-brief'))
    args=dict(conversation_id=cid,title='MCP task',instructions='Follow agreed brief',
        material_ids=[brief['id']],idempotency_key='dispatch-v1')
    assert 'error' in tool(anon,manager,'create_work_item',**args)
    args['requirement_evidence']={brief['id']:brief['requirement_brief']['evidence']}
    result = tool(anon,manager,'create_work_item',**args)
    assert result.get('saved'), result
    from app.db import session_scope
    from app.models import Message
    with session_scope() as db:
        ref = db.get(Message,result['message']['id']).work['refs'][0]
        assert ref['requirement_version'] == 1
        assert ref['requirement_evidence'] == brief['requirement_brief']['evidence']


@pytest.mark.parametrize('revise_during_planning', [False, True])
def test_coordinator_propagates_confirmed_basis_to_branches(client, anon, revise_during_planning):
    from .test_collaboration_planning import plan_body
    from .test_work import tool as work_tool
    cid,msg,tok = setup(client)
    other = make_token(client,'Peer',[cid],permissions=['read','execute_work'])
    brief = confirm(client,manual(client,cid,msg,'planning-brief'))
    started = client.post(f'/api/conversations/{cid}/coordinated-work',json={
        'client_message_id':'planning-start','instructions':'Allocate work against confirmed brief',
        'material_ids':[brief['id']], 'executor_token_ids':[tok['id'],other['id']],
        'requirement_evidence':{brief['id']:brief['requirement_brief']['evidence']}})
    assert started.status_code == 201, started.text
    run = work_tool(anon,tok,'claim_work_item',
        work_item_id=started.json()['work_item']['work_item_id'],idempotency_key='planning-claim')
    assert run.get('claimed'),run
    if revise_during_planning:
        changed = client.put(f"/api/messages/{brief['id']}/requirement-brief",json={
            'bump_version':True,'objective':'New scope','publish':True})
        assert changed.status_code == 200, changed.text
        confirm(client,changed.json())
    result = work_tool(anon,tok,'submit_collaboration_plan',**plan_body([tok,other],run))
    if revise_during_planning:
        assert 'requirement brief changed' in result.get('error',''), result
        assert len(client.get(f'/api/conversations/{cid}/work-items').json()['items']) == 1
    else:
        assert result.get('saved'),result
        assert len(client.get(f'/api/conversations/{cid}/work-items').json()['items']) == 4


@pytest.mark.parametrize('operation', ['inputs', 'continue'])
def test_existing_task_brief_materials_require_selected_version(client, operation):
    cid, msg, tok = setup(client)
    brief = confirm(client, manual(client, cid, msg, 'existing-task'))
    created = client.post(f'/api/conversations/{cid}/work-items', json={
        'title': 'Existing task', 'instructions': 'Start work', 'executor_token_id': tok['id']})
    assert created.status_code == 201, created.text
    wid = created.json()['work_item']['work_item_id']
    if operation == 'continue':
        assert client.post(f'/api/work-items/{wid}/cancel', json={}).status_code == 200
    body = {'text': 'Use this confirmed requirement', 'material_ids': [brief['id']]}
    if operation == 'inputs':
        body['kind'] = 'follow_up'
    endpoint = f'/api/work-items/{wid}/{operation}'
    assert client.post(endpoint, json=body).status_code == 409
    body['requirement_evidence'] = {brief['id']: 'stale-evidence'}
    assert client.post(endpoint, json=body).status_code == 409
    body['requirement_evidence'] = {brief['id']: brief['requirement_brief']['evidence']}
    result = client.post(endpoint, json=body)
    assert result.status_code in (200, 201), result.text


def test_changed_source_rejects_old_synthesis_until_resummarized(client, anon):
    cid, msg, tok = setup(client)
    brief = create(client, cid, msg, 'source-changed', summarizer_token_id=tok['id'], auto_publish=True)
    request = brief['requirement_brief']['summarizer']['request_id']
    edited = client.patch(f"/api/messages/{msg['id']}", json={
        'text': 'NEW requirement: CSV only', 'base_revision': msg['text_revision']})
    assert edited.status_code == 200, edited.text
    late = tool(anon, tok, 'submit_requirement_brief_draft', message_id=brief['id'],
        request_id=request, title='Old draft', objective='OLD goal', requirements=['OLD requirements'])
    assert 'sources changed' in late.get('error', ''), late
    assert brief['id'] not in str(tool(anon, tok, 'list_my_work')['requirement_briefs'])
    current = next(m for m in client.get(f'/api/conversations/{cid}/messages').json()['items'] if m['id'] == brief['id'])
    assert current['requirement_brief'] == brief['requirement_brief'], 'rejected submission must not rebaseline sources'
    revised = client.put(f"/api/messages/{brief['id']}/requirement-brief", json={
        'resummarize': True, 'hint': 'Read the new CSV requirement', 'publish': True})
    assert revised.status_code == 200, revised.text
    fresh_request = revised.json()['requirement_brief']['summarizer']['request_id']
    assert fresh_request != request
    stale = tool(anon, tok, 'submit_requirement_brief_draft', message_id=brief['id'],
        request_id=request, title='Old draft', objective='OLD goal', requirements=['OLD requirements'])
    assert 'request changed' in stale.get('error', ''), stale
    fresh = tool(anon, tok, 'submit_requirement_brief_draft', message_id=brief['id'],
        request_id=fresh_request, title='New draft', objective='CSV', requirements=['CSV only'])
    assert fresh.get('status') == 'pending_confirmation', fresh
    current = next(m for m in client.get(f'/api/conversations/{cid}/messages').json()['items'] if m['id'] == brief['id'])
    assert confirm(client, current)['requirement_brief']['objective'] == 'CSV'


@pytest.mark.parametrize('shared', [False, True])
def test_conversation_files_include_message_author(client, shared):
    if shared:
        space = client.post('/api/spaces', json={'name': 'File authors'}).json()
        client.headers['X-Convault-Space'] = str(space['id'])
    cid = new_conversation(client, 'File authors')['id']
    att = upload(client, cid, 'author.txt', b'file author')
    msg = send(client, cid, 'File source', [att['id']])
    response = client.get(f'/api/conversations/{cid}/files')
    assert response.status_code == 200, response.text
    item = next(a for a in response.json()['items'] if a['id'] == att['id'])
    assert 'author_user_id' in item
    assert item['author_user_id'] == (client.get('/api/auth/me').json()['user_id'] if shared else None)
