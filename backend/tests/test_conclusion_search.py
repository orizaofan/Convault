from .conftest import send
from .test_board_snapshot import png, snapshot
from .test_collaboration_flow import setup, deliver
from .test_live_board import join, submit as commit, draw
from .test_work import tool
from .test_work_continue import claim, submit, task


def search(client, query='发布', **params):
    r = client.get('/api/search', params={'q':query, **params})
    assert r.status_code == 200, r.text
    return r.json()['items']


def inbox(client):
    data = client.get('/api/work-items/continue').json()
    return data['attention'], {s['key']: s['items'] for s in data['sections']}


def test_adoption_lookup_and_unrelated_decisions(client, anon):
    from .conftest import upload
    cid, ts, _, body = setup(client)
    report = send(client, cid, '发布报告 198/200')
    with join(client, cid) as (ws, _):
        commit(ws, draw('first'))
    image = upload(client, cid, 'board.png', png(), 'image/png')
    board = client.post(f'/api/conversations/{cid}/messages', json=snapshot(image['id'])).json()
    body.update(title='灰度发布安排', material_ids=[report['id'],board['id']])
    ov = client.post(f'/api/conversations/{cid}/collaborations', json=body).json()
    wid = ov['work_item']['work_item_id']
    ids = [b['work_item_id'] for b in ov['collaboration']['branches']]
    for i, bid in enumerate(ids):
        run = claim(anon, ts[i], bid)
        question = tool(anon, ts[i], 'request_user_input', run_id=run['run_id'], question='是否分区？', idempotency_key=f'ask-question-{i}')
        assert 'error' not in question, question
    assert inbox(client)[0] == 2
    for i, bid in enumerate(ids):
        client.post(f'/api/work-items/{bid}/inputs', json={'kind':'answer','text':'分区'}).raise_for_status()
        deliver(anon, ts[i], bid, f'b{i}')
    result = submit(anon, ts[2], claim(anon,ts[2],wid)['run_id'], '同意上线')
    mid = result['result_message_id']
    assert search(client, '同意')[0]['conclusion']['state'] == 'draft'
    assert not search(client, adopted_only=True)
    ask = task(client, cid, '另一项决定', ts[0])
    tool(anon, ts[0], 'request_user_input', run_id=claim(anon,ts[0],ask)['run_id'],
         question='周五发布吗？', idempotency_key='ask-other')
    count, sections = inbox(client)
    assert count == 2 and len(sections['needs_you']) == 1 and not sections['new_results']
    review, = sections['reviews']
    assert {r['work_item_id'] for r in review['grouped_results']} == set(ids)
    detail = f'/api/messages/{mid}/conclusion'
    refs = client.get(detail).json()['links']
    assert [r['kind'] for r in refs].count('question') == 2
    assert {r['seq'] for r in refs if r['kind'] in ('material', 'board')} == {report['seq'],board['seq']}
    assert any(r['kind']=='board' for r in refs)
    assert not any('周五' in r['text'] for r in refs)
    assert inbox(client) == (count, sections)
    client.post(f'/api/work-items/{wid}/seen',json={'result_message_id':mid}).raise_for_status()
    assert inbox(client)[0] == 2
    view = client.get(f'/api/work-items/{wid}/collaboration').json()
    client.post(f'/api/work-items/{wid}/confirmation', json={'result_message_id':mid,'evidence_token':view['evidence']}).raise_for_status()
    hit, = search(client,adopted_only=True)
    assert hit['message_id'] == mid and hit['conclusion']['state']=='adopted'
    assert hit['conclusion']['by'] and hit['excerpt']=='同意上线'
    before = inbox(client)
    assert before[0] == 1 and before[1]['needs_you'][0]['work_item_id'] == ask
    assert len(before[1]['new_results']) == 1
    assert client.get(detail).json()['conclusion']['state'] == 'adopted'
    assert before == inbox(client)
    client.patch('/api/messages/'+report['id'],json={'text':'发布报告更正','base_revision':0}).raise_for_status()
    assert search(client,adopted_only=True)[0]['conclusion']['state']=='changed'
    current = client.get(f'/api/work-items/{wid}/collaboration').json()
    client.post(f'/api/work-items/{wid}/collaboration/revision',json={
        'client_message_id':'revise','reason':'重新计算','evidence_token':current['evidence'],'result_message_id':mid}).raise_for_status()
    revised = claim(anon, ts[2], wid)
    assert tool(anon, ts[2], 'report_work_progress', run_id=revised['run_id'],
                inputs_through_seq=revised['context']['instructions'][-1]['seq'])['ok']
    latest = submit(anon, ts[2], revised['run_id'], '发布暂缓')
    assert search(client,'发布暂缓')[0]['conclusion']['state']=='revision'
    assert search(client,adopted_only=True)[0]['conclusion']['state']=='previous'
    history = client.get(detail).json()['links']
    assert any(r['kind']=='latest' and r['text']=='发布暂缓' for r in history)
    assert not any(r['text']=='重新计算' for r in history)
    assert latest['result_message_id'] != mid
    client.delete('/api/messages/'+board['id']).raise_for_status()
    assert all(r['kind']!='board' for r in client.get(detail).json()['links'])
    client.patch(f'/api/conversations/{cid}', json={'archived':True}).raise_for_status()
    assert not search(client,adopted_only=True)
    assert len(search(client,adopted_only=True,include_archived=True)) == 1
    assert inbox(client)[0] == 0


def test_reviewer_scope_and_removed_members(client, anon, app, settings):
    from fastapi.testclient import TestClient
    from .conftest import provision_user, login

    uid = provision_user(settings.database_url, 'reviewer', 'reviewer-pass-123')['id']
    reviewer = login(TestClient(app), username='reviewer', password='reviewer-pass-123')
    cid, ts, h, body = setup(client, shared=True, reviewer=uid)
    members = '/api/spaces/'+h['X-Convault-Space']+'/members'
    client.post(members, json={'username':'reviewer','role':'member'}).raise_for_status()
    ov = client.post(f'/api/conversations/{cid}/collaborations',headers=h,json=body).json()
    wid = ov['work_item']['work_item_id']
    for i, b in enumerate(ov['collaboration']['branches']):
        deliver(anon,ts[i],b['work_item_id'],f'part-{i}')
    mid = deliver(anon,ts[2],wid,'release')['result_message_id']
    assert client.get('/api/work-items/continue',headers=h).json()['attention'] == 0
    assert reviewer.get('/api/work-items/continue',headers=h).json()['attention'] == 1
    path = f'/api/work-items/{wid}'
    view = reviewer.get(path+'/collaboration',headers=h).json()
    reviewer.post(path+'/confirmation',headers=h,json=dict(result_message_id=mid,evidence_token=view['evidence'])).raise_for_status()
    detail = '/api/messages/'+mid+'/conclusion'
    assert reviewer.get(detail, headers=h).json()['conclusion']['by'] == 'reviewer'
    assert client.get(detail).status_code == 404
    assert not search(client,'release',adopted_only=True)
    client.patch(members+'/'+str(uid),json={'role':'viewer'}).raise_for_status()
    assert reviewer.get(detail,headers=h).status_code == 200
    client.delete(members+'/'+str(uid)).raise_for_status()
    for url in (detail, '/api/search?q=release&adopted_only=true'):
        assert reviewer.get(url,headers=h).status_code in (401,403,404)


def test_adoption_pages_preserve_order_and_pending_changes(client, anon):
    cid, ts, _, body = setup(client)
    ov = client.post(f'/api/conversations/{cid}/collaborations',json=body).json()
    path = '/api/work-items/'+ov['work_item']['work_item_id']
    for i,b in enumerate(ov['collaboration']['branches']):
        deliver(anon, ts[i], b['work_item_id'], f'branch-{i}')
    mids = []
    for i in range(2):
        mid = deliver(anon,ts[2],ov['work_item']['work_item_id'],f'release-{i}')['result_message_id']
        mids.append(mid)
        view = client.get(path+'/collaboration').json()
        key = dict(result_message_id=mid,evidence_token=view['evidence'])
        client.post(path+'/confirmation',json=key).raise_for_status()
        if i == 0:
            client.post(path+'/collaboration/revision',json=dict(**key,client_message_id='next-round',reason='更新排期')).raise_for_status()
    params = dict(q='release', adopted_only=True, limit=1)
    current = dict(q='release', current_only=True, limit=1)
    exact = client.get('/api/search', params=current).json()
    assert [r['message_id'] for r in exact['items']] == [mids[1]] and not exact['has_more']
    seq = exact['items'][0]['message_seq']
    only = tool(anon, ts[2], 'get_messages', conversation_id=cid, after_seq=seq-1, limit=1)['items']
    assert only[0]['id'] == mids[1] and only[0]['work']['round'] == 2
    tasks = tool(anon, ts[2], 'find_work_items', conversation_id=cid)['items']
    branch = next(t for t in tasks if t['work_item_id'] == b['work_item_id'])
    assert branch['latest_delivery']['round'] == 1
    assert tool(anon, ts[2], 'search_content', query='release', current_only=True)['count'] == 1
    first = client.get('/api/search',params=params).json()
    assert first['items'][0]['message_id'] == mids[1] and first['has_more']
    assert client.get('/api/search',params={**current,'cursor':first['next_cursor']}).status_code == 400
    second = client.get('/api/search',params={**params,'cursor':first['next_cursor']}).json()
    assert second['items'][0]['message_id'] == mids[0] and not second['has_more']
    assert client.get('/api/search',params=dict(q='release',types='message',cursor=first['next_cursor'])).status_code == 400
    client.post(path+'/inputs',json={'kind':'follow_up','text':'补充要求'}).raise_for_status()
    assert search(client,'release',adopted_only=True)[0]['conclusion']['state'] == 'changed'
    assert not search(client, 'release', current_only=True)
    count, sections = inbox(client)
    assert count == 1 and len(sections['additions']) == 1 and not sections['reviews']


def test_failed_revision_does_not_replace_a_conclusion(client, anon):
    cid, tokens, _, body = setup(client)
    result = client.post(f'/api/conversations/{cid}/collaborations', json=body).json()
    wid = result['work_item']['work_item_id']
    for i, branch in enumerate(result['collaboration']['branches']):
        deliver(anon, tokens[i], branch['work_item_id'], f'part-{i}')
    mid = deliver(anon, tokens[2], wid, 'release')['result_message_id']
    path = f'/api/work-items/{wid}'
    view = client.get(path + '/collaboration').json()
    key = dict(result_message_id=mid, evidence_token=view['evidence'])
    client.post(path + '/confirmation', json=key).raise_for_status()
    client.post(path + '/collaboration/revision', json=dict(
        **key, client_message_id='retry', reason='更新排期')).raise_for_status()
    run = claim(anon, tokens[2], wid)
    failure = tool(anon, tokens[2], 'submit_work_result', run_id=run['run_id'],
                   summary='数据不可用', outcome='failed', idempotency_key='failed-revision')
    assert failure.get('saved'), failure
    hit, = search(client, 'release', adopted_only=True)
    assert hit['conclusion']['state'] == 'changed'
    details = client.get(f'/api/messages/{mid}/conclusion').json()
    assert all(row['kind'] != 'latest' for row in details['links'])
