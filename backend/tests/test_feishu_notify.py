import json
import time
from app.db import tenant_session, control_session, space_session
from app.models import ImConnection, Job
from app.messaging import feishu_notify as fs
from .conftest import new_conversation


def paired(client):
    uid = client.get('/api/auth/me').json()['user_id']
    r = client.post('/api/im/feishu', json=dict(app_id='cli_notice', encrypt_key='k'*32, verification_token='v'*32))
    assert r.status_code == 201, r.text
    iid = r.json()['id']
    with control_session() as db:
        c = db.get(ImConnection, iid)
        c.config = {**c.config, 'paired':['tenant','open-user','private-chat'], 'since':1}
    path = f'/api/im/feishu/{iid}/notifications'
    assert client.put(path,json={'enabled':True}).status_code == 400
    r = client.put(path,json={'enabled':True,'app_secret':'secret-app-value-1234'})
    assert r.status_code == 200, r.text
    assert 'secret-app-value' not in client.get('/api/im/connections').text
    return uid, iid, path


def test_private_notice_delivery_and_revocation(client, settings, monkeypatch):
    uid, iid, path = paired(client)
    cid = new_conversation(client,'Do not disclose title')['id']
    calls = []
    class Response:
        status_code=200
        def json(self): return {'code':0, 'tenant_access_token':'test-token'}
    def post(url, **kw):
        calls.append((url,kw)); return Response()
    monkeypatch.setattr(fs.requests,'post',post)
    with tenant_session(uid) as db:
        fs.queue(db,uid,'receipt',cid,'event1')
        db.flush()
        payload = db.query(Job).filter(Job.kind==fs.JOB_KIND).one().payload
    assert 'Do not disclose' not in str(payload) and 'secret-app-value' not in str(payload)
    with tenant_session(uid): fs.deliver(settings,payload)
    assert len(calls)==2
    sent = calls[-1][1]['json']
    assert sent['receive_id']=='open-user'
    assert 'Do not disclose' not in sent['content'] and '收件箱' in sent['content']
    assert cid in sent['content'] and 'test-token' not in sent['content']
    with tenant_session(uid): fs.deliver(settings,payload)
    assert calls[-1][1]['json']['uuid']==sent['uuid']
    assert client.put(path,json={'enabled':False}).status_code==200
    with tenant_session(uid): fs.deliver(settings,payload)
    assert len(calls)==4
    assert client.put(path,json={'enabled':True}).status_code==200
    with tenant_session(uid): fs.deliver(settings,payload)
    assert len(calls)==4  # re-enabling does not resurrect old queue entries
    with control_session() as db:
        c=db.get(ImConnection,iid); generation=c.config['notify_generation']
    payload={**payload,'generation':generation,'expires':time.time()-1}
    with tenant_session(uid): fs.deliver(settings,payload)
    assert len(calls)==4
    client.delete(f'/api/im/feishu/{iid}/pair')
    with tenant_session(uid): fs.deliver(settings,{**payload,'expires':time.time()+60})
    assert len(calls)==4


def test_shared_notice_rechecks_membership(client,settings,monkeypatch):
    uid,iid,path=paired(client)
    sid=client.post('/api/spaces',json={'name':'Shared notice'}).json()['id']
    cid=client.post('/api/conversations',headers={'X-Convault-Space':str(sid)},json={'title':'Shared'}).json()['id']
    with space_session(sid,actor_user_id=uid) as db:
        fs.queue(db,uid,'receipt',cid,'event')
        payload=db.query(Job).filter(Job.kind==fs.JOB_KIND).one().payload
    def forbidden(*a,**k): raise AssertionError('Must not contact Feishu')
    monkeypatch.setattr(fs.requests,'post',forbidden)
    with tenant_session(uid): fs.deliver(settings,payload)  # wrong tenant context
    from app.models import SpaceMember
    with control_session() as db: db.delete(db.get(SpaceMember,(sid,uid)))
    with space_session(sid): fs.deliver(settings,payload)


def test_provider_errors_do_not_leak_secrets(monkeypatch):
    def post(*a,**k): raise fs.requests.RequestException('secret-app-value-1234')
    monkeypatch.setattr(fs.requests,'post',post)
    import pytest
    with pytest.raises(RuntimeError, match='Feishu request failed') as err:
        fs._post('auth/v3/tenant_access_token/internal',{'app_secret':'secret-app-value-1234'})
    assert 'secret-app-value' not in str(err.value)


def test_collaboration_notifications_are_transactional_and_deduplicated(client, anon):
    from .test_collaboration_flow import setup, deliver
    uid,iid,path=paired(client)
    cid,ts,h,body=setup(client)
    ov=client.post(f'/api/conversations/{cid}/collaborations',json=body).json()
    wid=ov['work_item']['work_item_id']
    for i,b in enumerate(ov['collaboration']['branches']):
        deliver(anon,ts[i],b['work_item_id'],f'b{i}')
    final=deliver(anon,ts[2],wid,'final')
    with control_session() as db:
        assert [j.payload['kind'] for j in db.query(Job).filter(Job.kind==fs.JOB_KIND)] == ['review']
    view=client.get(f'/api/work-items/{wid}/collaboration').json()
    for _ in range(2):
        r=client.post(f'/api/work-items/{wid}/confirmation',json={'result_message_id':final['result_message_id'],'evidence_token':view['evidence']})
        assert r.status_code==200,r.text
    with control_session() as db:
        kinds=sorted(j.payload['kind'] for j in db.query(Job).filter(Job.kind==fs.JOB_KIND))
        assert kinds==['confirmed','review']


def test_tenant_token_caching_and_eviction_on_error(client, settings, monkeypatch):
    fs._token_cache.clear()
    uid, iid, _ = paired(client)
    cid = new_conversation(client, 'Token cache check')['id']
    calls = []
    fail_send = False

    class Resp:
        def __init__(self, data):
            self.status_code = 200
            self._data = data

        def json(self):
            return self._data

    def post(url, **kw):
        calls.append(url)
        if 'tenant_access_token' in url:
            return Resp({'code': 0, 'tenant_access_token': f'cached-{len(calls)}', 'expire': 7200})
        if fail_send:
            return Resp({'code': 99991663})
        return Resp({'code': 0})

    monkeypatch.setattr(fs.requests, 'post', post)
    with tenant_session(uid) as db:
        fs.queue(db, uid, 'receipt', cid, 'ev-cache-1')
        db.flush()
        p1 = db.query(Job).filter(Job.kind == fs.JOB_KIND).one().payload

    with tenant_session(uid):
        fs.deliver(settings, p1)
        fs.deliver(settings, {**p1, 'uuid': 'u2'})
    # Only 1 token request + 2 message requests = 3 total HTTP calls
    assert len(calls) == 3
    assert calls.count('https://open.feishu.cn/open-apis/auth/v3/tenant_access_token/internal') == 1

    fail_send = True
    import pytest
    with pytest.raises(RuntimeError), tenant_session(uid):
        fs.deliver(settings, {**p1, 'uuid': 'u3'})
    # Failed send evicted cached token so next attempt re-authenticates
    assert len(fs._token_cache) == 0


def test_failed_collaboration_branch_queues_notice_and_drops_once_continued(client, anon, settings, monkeypatch):
    from .test_collaboration_flow import setup
    from .test_recorder import tool

    uid, iid, _ = paired(client)
    cid, ts, _, body = setup(client)
    ov = client.post(f'/api/conversations/{cid}/collaborations', json=body).json()
    wid = ov['work_item']['work_item_id']
    b0 = ov['collaboration']['branches'][0]['work_item_id']

    cl = tool(anon, ts[0], 'claim_work_item', work_item_id=b0, idempotency_key='review-fb-cl-1')
    assert tool(anon, ts[0], 'submit_work_result', run_id=cl['run_id'], summary='解析出错',
                outcome='failed', idempotency_key='fb-sub-1')['saved']

    view = client.get(f'/api/work-items/{wid}/collaboration').json()
    assert view['failed_branch_count'] == 1
    with tenant_session(uid) as db:
        jobs = [j.payload for j in db.query(Job).filter(Job.kind == fs.JOB_KIND)]
    assert [j['kind'] for j in jobs] == ['failed'] and jobs[0]['work_item_id'] == b0

    # Once the user reopens the failed branch, a delayed Feishu notice is suppressed.
    assert client.post(f'/api/work-items/{b0}/continue', json={'text': '请重试'}).status_code == 200
    def forbidden(*_a, **_kw): raise AssertionError('Stale failed notice must not deliver after continue')
    monkeypatch.setattr(fs.requests, 'post', forbidden)
    with tenant_session(uid):
        fs.deliver(settings, jobs[0])


def test_restore_reconciles_paired_notification(client, settings):
    from app.storage.archives import reconcile_restored_state

    paired(client)
    assert reconcile_restored_state(settings)["verified_secrets"] >= 2
