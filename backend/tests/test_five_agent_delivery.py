from concurrent.futures import ThreadPoolExecutor
from threading import Barrier
import pytest
from app.services import webhooks
from .conftest import make_token
from .test_collaboration_flow import setup
from .test_work import EXECUTOR
from .test_recorder import tool


def test_concurrent_first_claims_publish_one_complete_key(settings, tmp_path, monkeypatch):
    cfg = settings.model_copy(update={"data_dir": tmp_path})
    target = tmp_path / ".webhook.key"
    ready = Barrier(5)
    link = webhooks.os.link

    def publish(source, dest, *args, **kwargs):
        if dest == target:
            ready.wait(timeout=10)
        return link(source, dest, *args, **kwargs)

    monkeypatch.setattr(webhooks.os, "link", publish)
    with ThreadPoolExecutor(5) as pool:
        keys = list(pool.map(webhooks._master_key, [cfg] * 5))
    assert len(set(keys)) == 1 and len(keys[0]) == 32
    assert webhooks._master_key(cfg) == keys[0]
    assert target.stat().st_mode & 0o777 == 0o600
    assert list(tmp_path.iterdir()) == [target]


@pytest.mark.parametrize('shared',[False,True])
def test_five_agents_parallel_delivery_unblocks_summary_once(client,anon,monkeypatch,shared):
    cid,tokens,h,body=setup(client,shared=shared)
    for i in range(3,5):
        if shared:
            r=client.post('/api/tokens',headers=h,json={'name':f'agent-{i}'})
            assert r.status_code==201,r.text
            tokens.append(r.json())
        else: tokens.append(make_token(client,f'agent-{i}',[],permissions=EXECUTOR))
    body['branches']=[{'executor_token_id':t['id'],'title':f'Branch {i}','instructions':f'Deliver part {i}'} for i,t in enumerate(tokens)]
    body['summary_executor_token_id']=tokens[0]['id']
    created=client.post(f'/api/conversations/{cid}/collaborations',headers=h,json=body)
    assert created.status_code==201,created.text
    data=created.json(); final=data['work_item']['work_item_id']; branches=data['collaboration']['branches']
    with ThreadPoolExecutor(5) as pool:
        runs=list(pool.map(lambda i:tool(anon,tokens[i],'claim_work_item',work_item_id=branches[i]['work_item_id'],idempotency_key=f'five-claim-{i}',fenced=True),range(5)))
    assert all(r.get('claimed') for r in runs),[r.get('error') for r in runs]
    wakes=[]
    original=webhooks.enqueue_wake
    def wake(db,tid,reason,**kwargs):
        if kwargs.get('work_item_id')==final and reason=='work_assigned':wakes.append(final)
        return original(db,tid,reason,**kwargs)
    monkeypatch.setattr(webhooks,'enqueue_wake',wake)
    with ThreadPoolExecutor(5) as pool:
        results=list(pool.map(lambda i:tool(anon,tokens[i],'submit_work_result',run_id=runs[i]['run_id'],lease_token=runs[i]['lease_token'],summary=f'Part {i} finished',idempotency_key=f'five-result-{i}'),range(5)))
    assert all(r.get('saved') for r in results),[r.get('error') for r in results]
    assert len({r['seq'] for r in results})==5
    assert wakes==[final],wakes
    summary=tool(anon,tokens[0],'claim_work_item',work_item_id=final,idempotency_key='five-summary',fenced=True)
    assert summary.get('claimed'),summary.get('error')
    # Reading the list after delivery must not depend on unread results or live leases.
    assert tool(anon,tokens[0],'submit_work_result',run_id=summary['run_id'],lease_token=summary['lease_token'],
                summary='Complete',idempotency_key='five-final-result')['saved']
    members = {t['id'] for t in tokens}
    listing = client.get('/api/conversations',headers=h).json()['items']
    assert set(next(c for c in listing if c['id']==cid)['avatar_token_ids']) == members
    assert set(client.get(f'/api/conversations/{cid}',headers=h).json()['avatar_token_ids']) == members
