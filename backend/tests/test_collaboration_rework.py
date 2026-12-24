import pytest
from .test_collaboration_flow import setup, deliver
from .test_collaboration_planning import plan_body
from .test_work import tool


def prepare(client, anon, shared=False, allow=True):
    cid, tokens, h, _ = setup(client, shared=shared)
    a, b = tokens[:2]
    body = dict(client_message_id='rework1', instructions='检查尺寸并组装',
                executor_token_ids=[a['id'], b['id']], allow_rework=allow)
    path = f'/api/conversations/{cid}/coordinated-work'
    root = client.post(path, headers=h, json=body).json()
    assert client.post(path, headers=h, json={**body, 'allow_rework': not allow}).status_code == 409
    plan = tool(anon, a, 'claim_work_item', work_item_id=root['work_item']['work_item_id'], idempotency_key='rework-plan')
    final = tool(anon, a, 'submit_collaboration_plan', **plan_body(tokens, plan))
    wid = final['work_item']['work_item_id']
    first, second = final['collaboration']['branches']
    deliver(anon, a, first['work_item_id'], 'base')
    deliver(anon, b, second['work_item_id'], 'lid')
    run = tool(anon, a, 'claim_work_item', work_item_id=wid, idempotency_key='rework-summary')
    assert run['context']['collaboration']['allow_rework'] is allow
    args = dict(run_id=run['run_id'], branch_work_item_id=second['work_item_id'], text='改为49', idempotency_key='rework-redo')
    return a, b, h, wid, args


@pytest.mark.parametrize('shared', [False, True])
def test_rework_lost_reply(client, anon, shared):
    a, b, h, wid, args = prepare(client, anon, shared)
    op = 'return_branch_for_revision'
    assert 'error' in tool(anon, b, op, **args)
    first = tool(anon, a, op, **args)
    assert first.get('released'), first
    assert tool(anon, a, op, **args) == {**first, 'replayed': True}
    assert 'error' in tool(anon, a, op, **{**args, 'text': 'changed'})
    assert 'error' in tool(anon, a, op, **{**args, 'idempotency_key': 'rework-second'})
    view = client.get(f'/api/work-items/{wid}/collaboration', headers=h).json()
    assert view['summary']['status'] == 'pending'
    assert [w['status'] for w in view['branches']] == ['completed', 'pending']
    deliver(anon, b, args['branch_work_item_id'], 'corrected')
    second = tool(anon, a, 'claim_work_item', work_item_id=wid, idempotency_key='new-summary')
    assert second['context']['collaboration']['rework']['branch_work_item_id'] == args['branch_work_item_id']
    assert 'error' in tool(anon, a, op, **{**args, 'run_id': second['run_id'], 'idempotency_key': 'rework-third'})
    assert tool(anon, a, 'submit_work_result', run_id=second['run_id'], summary='ok', idempotency_key='rework-done')['saved']


def test_rework_rollback(client, anon, monkeypatch):
    from app.services import work
    a, b, h, wid, args = prepare(client, anon)
    def interrupt(*args, **kw):
        from app.services.conversations import Invalid
        raise Invalid('Interrupted before release')
    with monkeypatch.context() as patch:
        patch.setattr(work, '_finish_release', interrupt)
        assert 'error' in tool(anon, a, 'return_branch_for_revision', **args)
    view = client.get(f'/api/work-items/{wid}/collaboration', headers=h).json()
    assert view['summary']['status'] == 'in_progress' and not view['rework']
    assert view['branches'][1]['status'] == 'completed'
    assert tool(anon, a, 'return_branch_for_revision', **args)['released']


def test_rework_disabled(client, anon):
    a, _, _, _, args = prepare(client, anon, allow=False)
    assert 'error' in tool(anon, a, 'return_branch_for_revision', **args)
