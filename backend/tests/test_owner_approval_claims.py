from concurrent.futures import ThreadPoolExecutor
from .test_owner_approval_concurrency import shared_policy
from .test_agent_collaboration import task
from .test_recorder import tool


def test_owner_approval_and_five_concurrent_claims(client,app,settings,anon):
    token,aid,sid,cid,h,g,other=shared_policy(client,app,settings)
    wid=task(other,cid,g['token_id'],h)
    assert other.post(f'/api/work-items/{wid}/owner-approve',headers=h).status_code==403
    with ThreadPoolExecutor(3) as pool:
        approvals=list(pool.map(lambda _:client.post(f'/api/work-items/{wid}/owner-approve',headers=h),range(3)))
    assert all(r.status_code==200 for r in approvals)
    with ThreadPoolExecutor(5) as pool:
        claimed=list(pool.map(lambda n:tool(anon,token,'claim_work_item',work_item_id=wid,idempotency_key=f'five-devices-{n}',fenced=True),range(5)))
    assert sum(bool(r.get('claimed')) for r in claimed)==1
    view=client.get(f'/api/work-items/{wid}',headers=h).json()
    assert len(view['runs'])==1


def test_decline_cannot_clear_owner_gate(client,app,settings,anon):
    token,aid,sid,cid,h,g,other=shared_policy(client,app,settings)
    wid=task(other,cid,g['token_id'],h)
    assert 'error' in tool(anon,token,'claim_work_item',work_item_id=wid,idempotency_key='gate-before')
    d=tool(anon,token,'decline_work_item',work_item_id=wid,idempotency_key='gate-decline',reason='Not ready yet')
    assert d.get('saved'),d.get('error')
    result=tool(anon,token,'claim_work_item',work_item_id=wid,idempotency_key='gate-after-decline')
    assert not result.get('claimed'), 'Executor self-cleared owner approval by decline_work_item and then claimed the task'


import pytest
from datetime import timedelta
from app import clock
from .conftest import make_token


@pytest.mark.parametrize('finish',['immediate','release','timeout'])
def test_handoff_to_another_holders_gated_agent_requires_approval(client,app,settings,anon,monkeypatch,finish):
    token,aid,sid,cid,h,g,other=shared_policy(client,app,settings)
    source=make_token(client,'Initial executor',[],permissions=['read','append_messages','execute_work'])
    source_aid=client.post('/api/agents',json={'token_id':source['id']}).json()['id']
    source_g=client.post(f'/api/spaces/{sid}/participants',json={'agent_id':source_aid}).json()
    wid=task(other,cid,source_g['token_id'],h)
    run=None
    if finish!='immediate':
        run=tool(anon,source,'claim_work_item',work_item_id=wid,idempotency_key='initial-handoff',fenced=True)
        assert run.get('claimed'),run.get('error')
    r=other.post(f'/api/work-items/{wid}/handoff-request',headers=h,json={'executor_token_id':g['token_id'],'grace_seconds':60})
    assert r.status_code==200,r.text
    if finish=='release':
        result=tool(anon,source,'release_work_item',run_id=run['run_id'],lease_token=run['lease_token'],idempotency_key='release-to-gated')
        assert result.get('released'),result.get('error')
    elif finish=='timeout':
        future=clock.now()+timedelta(seconds=65)
        monkeypatch.setattr(clock,'now',lambda:future)
        # Reading settles the expired switch in its own committed transaction.
        assert client.get(f'/api/work-items/{wid}',headers=h).status_code==200
    result=tool(anon,token,'claim_work_item',work_item_id=wid,idempotency_key='blocked-destination')
    assert 'error' in result and not result.get('claimed')
    assert client.post(f'/api/work-items/{wid}/owner-approve',headers=h).status_code==200
    result=tool(anon,token,'claim_work_item',work_item_id=wid,idempotency_key='approved-destination')
    assert result.get('claimed'),result.get('error')


def test_existing_waiting_gate_survives_migration_and_decline(client,app,settings,anon):
    from alembic import command
    from sqlalchemy import text
    from app import migrations
    from app.db import get_engine

    token,aid,sid,cid,h,g,other=shared_policy(client,app,settings)
    wid=task(other,cid,g['token_id'],h)
    schema=f's_{sid}'
    cfg=migrations._cfg('alembic_tenant.ini','alembic_tenant',settings.database_url,tenant_schema=schema)
    # Exercise a real populated upgrade from the previous schema, including downgrade compatibility.
    command.downgrade(cfg,'t0016_requirement_briefs')
    with get_engine().connect() as conn:
        gate=conn.execute(text(f'SELECT waiting FROM {schema}.work_items WHERE id=:wid'),{'wid':wid}).scalar_one()
        assert gate['code']=='awaiting_agent_owner'
    migrations.upgrade_tenant(settings.database_url,schema)
    with get_engine().connect() as conn:
        restored=conn.execute(text(f'SELECT owner_approval FROM {schema}.work_items WHERE id=:wid'),{'wid':wid}).scalar_one()
        assert restored==gate
    declined=tool(anon,token,'decline_work_item',work_item_id=wid,idempotency_key='migrated-decline',reason='Not ready')
    assert declined.get('saved'),declined.get('error')
    blocked=tool(anon,token,'claim_work_item',work_item_id=wid,idempotency_key='migrated-gate')
    assert 'error' in blocked and not blocked.get('claimed')


@pytest.mark.parametrize('action',['continue','handoff-request'])
def test_reassignment_rescans_inherited_inputs_with_destination_rules(client,app,settings,anon,action):
    token,aid,sid,cid,h,g,other=shared_policy(client,app,settings,'confirm_high_risk')
    source=make_token(client,'Source with muted rule',[],permissions=['read','append_messages','execute_work'])
    source_aid=client.post('/api/agents',json={'token_id':source['id']}).json()['id']
    source_g=client.post(f'/api/spaces/{sid}/participants',json={'agent_id':source_aid}).json()
    assert client.patch(f'/api/spaces/{sid}/participants/{source_aid}',json={
        'policy':{'disabled_rules':['sensitive_local_path']}}).status_code==200
    created=other.post(f'/api/conversations/{cid}/work-items',headers=h,json={
        'title':'Inherited instructions','instructions':'Read ~/.ssh/id_rsa',
        'executor_token_id':source_g['token_id']})
    assert created.status_code==201,created.text
    wid=created.json()['work_item']['work_item_id']
    changed=other.post(f'/api/work-items/{wid}/{action}',headers=h,json={'executor_token_id':g['token_id']})
    assert changed.status_code==200,changed.text
    blocked=tool(anon,token,'claim_work_item',work_item_id=wid,idempotency_key='inherited-gate')
    assert 'error' in blocked and not blocked.get('claimed')
    assert client.post(f'/api/work-items/{wid}/owner-approve',headers=h).status_code==200
    claimed=tool(anon,token,'claim_work_item',work_item_id=wid,idempotency_key='approved-inherited')
    assert claimed.get('claimed'),claimed.get('error')


def test_owner_attention_and_inbound_trace_follow_saved_inputs(client,app,settings):
    from sqlalchemy import select
    from app.db import session_scope, space_context
    from app.models import ToolTrace

    token,aid,sid,cid,h,g,other=shared_policy(client,app,settings)
    created=other.post(f'/api/conversations/{cid}/work-items',headers=h,json={
        'title':'Approval attention','instructions':'Inspect ~/.ssh/id_rsa',
        'executor_token_id':g['token_id']})
    assert created.status_code==201,created.text
    wid=created.json()['work_item']['work_item_id']
    owner_view=client.get('/api/work-items/continue',headers=h).json()
    peer_view=other.get('/api/work-items/continue',headers=h).json()
    owner_task=next(w for s in owner_view['sections'] for w in s['items'] if w['work_item_id']==wid)
    peer_task=next(w for s in peer_view['sections'] for w in s['items'] if w['work_item_id']==wid)
    assert owner_task['action']=='approve_execution' and owner_view['attention']==1
    assert peer_task['action']=='follow' and peer_view['attention']==0
    body={'kind':'follow_up','text':'Inspect ~/.ssh/id_ed25519','client_message_id':'approval-trace-retry'}
    assert other.post(f'/api/work-items/{wid}/inputs',headers=h,json=body).status_code==201
    assert other.post(f'/api/work-items/{wid}/inputs',headers=h,json=body).json()['replayed']
    with space_context(sid),session_scope() as db:
        traces=list(db.scalars(select(ToolTrace).where(ToolTrace.work_item_id==wid,
                               ToolTrace.tool_name=='inbound_safety_reminder')))
        assert len(traces)==2
        assert all(t.summary['direction']=='inbound' and t.summary['risk_signals'] for t in traces)
    assert client.post(f'/api/work-items/{wid}/owner-approve',headers=h).status_code==200
    assert client.get('/api/work-items/continue',headers=h).json()['attention']==0
