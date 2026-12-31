from datetime import timedelta
import pytest
from app import clock
from app.db import tenant_session
from app.models import Message, WorkRun
from .test_collaboration_flow import setup, deliver
from .test_work import tool
from app.services.collaboration_planning import PLANNING_PROMPT


def start(client, shared=False):
    cid,ts,h,manual=setup(client,shared=shared)
    body=dict(client_message_id='automatic-plan-1',instructions='评估两种方案并给出建议',
              executor_token_ids=[ts[0]['id'],ts[1]['id']])
    path=f'/api/conversations/{cid}/coordinated-work'
    r=client.post(path,headers=h,json=body)
    assert r.status_code==201,r.text
    return cid,ts,h,body,r.json()


def plan_body(ts,run):
    return dict(run_id=run['run_id'],idempotency_key='submit-plan',summary_instructions='比较两方成果，说明结论与分歧',
        branches=[dict(executor_token_id=t['id'],title=f'分工{i}',instructions=f'独立完成职责{i}') for i,t in enumerate(ts[:2])])


@pytest.mark.parametrize('shared',[False,True])
def test_agent_allocates_user_approved_pool_once(client,anon,shared):
    cid,ts,h,body,root=start(client,shared)
    rootid=root['work_item']['work_item_id']
    assert root['collaboration']['planning']
    assert root['work_item']['title']=='评估两种方案并给出建议'
    assert client.post(f'/api/conversations/{cid}/coordinated-work',headers=h,json=body).json()['replayed']
    assert len(client.get(f'/api/conversations/{cid}/work-items',headers=h).json()['items'])==1
    run=tool(anon,ts[0],'claim_work_item',work_item_id=rootid,idempotency_key='plan-claim')
    assert 'submit_work_result_args' not in run
    assert run.get('claimed'),run
    payload=plan_body(ts,run)
    assert 'error' in tool(anon,ts[1],'submit_collaboration_plan',**payload)
    invalid={**payload,'branches':[payload['branches'][0],{**payload['branches'][1],'executor_token_id':ts[2]['id']}]}
    assert 'error' in tool(anon,ts[0],'submit_collaboration_plan',**invalid)
    assert len(client.get(f'/api/conversations/{cid}/work-items',headers=h).json()['items'])==1
    assert 'error' in tool(anon,ts[0],'submit_work_result',run_id=run['run_id'],summary='Only a plan',idempotency_key='no-dispatch')
    final=tool(anon,ts[0],'submit_collaboration_plan',**payload)
    assert final.get('saved'),final
    assert tool(anon,ts[0],'submit_collaboration_plan',**payload)['replayed']
    assert 'error' in tool(anon,ts[0],'submit_collaboration_plan',**{**payload,'summary_instructions':'Changed'})
    items = client.get(f'/api/conversations/{cid}/work-items',headers=h).json()['items']
    assert len(items) == 4
    synthesis = next(i for i in items if i["work_item_id"] == final["work_item"]["work_item_id"])
    peers = {i["work_item_id"] for i in items if i["parallel_group_id"]}
    assert set(synthesis["dispatch"]) == {"branch_ids", "planner_id"}
    assert synthesis["dispatch"]["planner_id"] == rootid
    assert set(synthesis["dispatch"]["branch_ids"]) == peers
    assert sum("dispatch" in i for i in items) == 1
    records = client.get(f"/api/conversations/{cid}/messages", headers=h).json()["items"]
    assert [m["work"]["work_item_id"] for m in records[-4:]] == [
        synthesis["work_item_id"], *synthesis["dispatch"]["branch_ids"], rootid,
    ]
    assert client.post(f'/api/work-items/{rootid}/cancel',headers=h,json={}).status_code==400
    assert client.post(f'/api/work-items/{rootid}/continue',headers=h,json={}).status_code==400
    wid=final['work_item']['work_item_id']
    assert 'error' in tool(anon,ts[0],'claim_work_item',work_item_id=wid,idempotency_key='early-summary')
    for i,b in enumerate(final['collaboration']['branches']):
        # The planner has delivered its plan, but there is no synthesis to invalidate yet.
        waiting = client.get(f'/api/work-items/{rootid}/collaboration', headers=h).json()
        assert waiting['summary_work_item_id'] == wid
        assert sum(branch['status'] == 'completed' for branch in waiting['branches']) == i
        assert waiting['state'] == 'in_progress'
        assert not waiting['basis_changed'] and not waiting['can_confirm']
        deliver(anon,ts[i],b['work_item_id'],f'branch-{i}')
    result=deliver(anon,ts[0],wid,'summary')
    view=client.get(f'/api/work-items/{wid}/collaboration',headers=h).json()
    assert view['state']=='pending_confirmation'
    accepted=client.post(f'/api/work-items/{wid}/confirmation',headers=h,json={'result_message_id':result['result_message_id'],'evidence_token':view['evidence']})
    assert accepted.status_code==200,accepted.text
    assert accepted.json()['state']=='confirmed'
    first = view['branches'][0]
    assert first['latest_delivery']['round'] == 1
    revision = dict(result_message_id=result['result_message_id'], evidence_token=view['evidence'],
                    client_message_id='alias-revision', branch_id=first['work_item_id'], reason='更新分工')
    for target in [rootid, wid]:
        revised = client.post(f'/api/work-items/{target}/collaboration/revision', headers=h, json=revision)
        assert revised.status_code == 200, revised.text
        assert revised.json()['summary_work_item_id'] == wid
        assert not revised.json()['can_confirm']
    assert len([m for m in client.get(f'/api/conversations/{cid}/messages', headers=h).json()['items']
                if (m['work'] or {}).get('kind') == 'follow_up']) == 2


@pytest.mark.parametrize('withdraw',['access','cancel','lease'])
def test_coordinator_cannot_dispatch_after_authority_ends(client,anon,withdraw):
    cid,ts,h,body,root=start(client)
    rootid=root['work_item']['work_item_id']
    run=tool(anon,ts[0],'claim_work_item',work_item_id=rootid,idempotency_key='plan-claim')
    if withdraw=='access':
        r=client.put(f"/api/tokens/{ts[1]['id']}/conversations",json={'conversation_ids':[]})
        assert r.status_code==200,r.text
    elif withdraw=='cancel':
        assert client.post(f'/api/work-items/{rootid}/cancel',json={}).status_code==200
    else:
        uid=client.get('/api/auth/me').json()['user_id']
        with tenant_session(uid) as db:
            db.get(WorkRun,run['run_id']).lease_expires_at=clock.now()-timedelta(seconds=1)
    res=tool(anon,ts[0],'submit_collaboration_plan',**plan_body(ts,run))
    assert 'error' in res,res
    assert len(client.get(f'/api/conversations/{cid}/work-items').json()['items'])==1


def test_normal_work_cannot_be_used_as_delegation(client,anon):
    cid,ts,h,manual=setup(client)
    normal=client.post(f'/api/conversations/{cid}/work-items',json=dict(title='ordinary',instructions='ordinary',executor_token_id=ts[0]['id'])).json()
    run=tool(anon,ts[0],'claim_work_item',work_item_id=normal['work_item']['work_item_id'],idempotency_key='ordinary-claim')
    assert 'error' in tool(anon,ts[0],'submit_collaboration_plan',**plan_body(ts,run))
    assert len(client.get(f'/api/conversations/{cid}/work-items').json()['items'])==1


def test_planner_must_read_and_pass_on_new_user_input(client,anon):
    cid,ts,h,body,root=start(client)
    rootid=root['work_item']['work_item_id']
    run=tool(anon,ts[0],'claim_work_item',work_item_id=rootid,idempotency_key='plan-claim')
    r=client.post(f'/api/work-items/{rootid}/inputs',json={'kind':'follow_up','text':'补充：只比较离线方案'})
    assert r.status_code==201,r.text
    payload=plan_body(ts,run)
    assert 'error' in tool(anon,ts[0],'submit_collaboration_plan',**payload)
    progress=tool(anon,ts[0],'report_work_progress',run_id=run['run_id'])
    assert progress.get('new_inputs'),progress
    assert 'PENDING_INPUTS' in tool(anon,ts[0],'submit_collaboration_plan',**payload)['error']
    assert tool(anon,ts[0],'report_work_progress',run_id=run['run_id'],
                inputs_through_seq=progress['new_inputs'][-1]['seq'])['ok']
    final=tool(anon,ts[0],'submit_collaboration_plan',**payload)
    assert final.get('saved'),final
    for b in final['collaboration']['branches']:
        ov=client.get(f"/api/work-items/{b['work_item_id']}").json()
        assert '只比较离线方案' in ov['instructions'][0]['text']


def test_planning_prompt_reaches_the_agent_but_is_never_shown_as_the_users_words(client,anon):
    cid,ts,h,body,root=start(client)
    rootid=root['work_item']['work_item_id']
    def shown():
        message=next(m for m in client.get(f'/api/conversations/{cid}/messages').json()['items']
                     if (m['work'] or {}).get('work_item_id')==rootid)
        return message, client.get(f'/api/work-items/{rootid}').json()['instructions'][0]
    message,entry=shown()
    assert message['text']==entry['text']==body['instructions']
    # A task planned before the prompt moved out of the message reads the same.
    uid=client.get('/api/auth/me').json()['user_id']
    with tenant_session(uid) as db:
        db.get(Message,message['id']).text+=PLANNING_PROMPT
    message,entry=shown()
    assert message['text']==entry['text']==body['instructions']
    run=tool(anon,ts[0],'claim_work_item',work_item_id=rootid,idempotency_key='plan-claim',context_mode='focused')
    assert run['context']['collaboration']['guidance']==PLANNING_PROMPT.strip()
    assert run['context']['instructions'][0]['text']==body['instructions']
    final=tool(anon,ts[0],'submit_collaboration_plan',**plan_body(ts,run))
    for b in final['collaboration']['branches']:
        ov=client.get(f"/api/work-items/{b['work_item_id']}").json()
        assert 'submit_collaboration_plan' not in ov['instructions'][0]['text']


@pytest.mark.parametrize('private', [False, True])
def test_recommended_team_never_restores_revoked_access(client, private):
    cid, tokens, _, _ = setup(client)
    if private:
        assert client.put(f'/api/conversations/{cid}/private', json={'private': True, 'withdraw_token_ids': []}).is_success
    first, second, other = [t['id'] for t in tokens]
    path = f'/api/conversations/{cid}/coordinated-work'

    def access(tid, allowed):
        assert client.put(f'/api/tokens/{tid}/conversations',
                          json={'conversation_ids': [cid] if allowed else []}).is_success

    def visible():
        return {e['token_id'] for e in client.get(f'/api/conversations/{cid}/executors').json()['executors']
                if e['has_access']}

    access(first, True)
    access(second, True)
    assert visible() == {first, second}
    body = dict(client_message_id='suggested-team', instructions='核对数据并汇总',
                executor_token_ids=[first, second], grant_token_ids=[])
    access(second, False)
    assert client.post(path, json=body).status_code == 403
    assert client.post(path, json={**body, 'grant_token_ids': [other]}).status_code == 400
    assert visible() == {first}
    assert client.get(f'/api/conversations/{cid}/work-items').json()['items'] == []

    # Manually adding a new participant cannot restore an expired coordinator grant.
    manual = {**body, 'grant_token_ids': [second], 'grant_private': True}
    access(first, False)
    assert client.post(path, json=manual).status_code == 403
    assert not visible()
    access(first, True)
    assert client.post(path, json=manual).status_code == 201
    assert visible() == {first, second}
    access(second, False)
    assert client.post(path, json=manual).json()['replayed']
    assert client.post(path, json=body).status_code == 409
    assert visible() == {first}


@pytest.mark.parametrize('shared', [False, True])
def test_recommended_pool_with_existing_grants(client, shared):
    cid, tokens, headers, _ = setup(client, shared=shared)
    ids = [t['id'] for t in tokens]
    if not shared:
        for tid in ids:
            assert client.put(f'/api/tokens/{tid}/conversations', json={'conversation_ids': [cid]}).is_success
    body = dict(client_message_id='existing-grants', instructions='共同核对',
                executor_token_ids=ids, coordinator_token_id=ids[1], grant_token_ids=[])
    path = f'/api/conversations/{cid}/coordinated-work'
    result = client.post(path, headers=headers, json=body)
    assert result.status_code == 201, result.text
    assert result.json()['work_item']['executor']['token_id'] == ids[1]
    assert client.post(path, headers=headers, json=body).json()['replayed']


def test_reviewer_change_on_planner_updates_synthesis(client, settings, app, anon):
    from .test_external_members import _account

    _, tokens, headers, _, root = start(client, True)
    uid = _account(app, settings, "reviewperson").get("/api/auth/me").json()["user_id"]
    sid = headers["X-Convault-Space"]
    assert client.post(f"/api/spaces/{sid}/members", json={"username": "reviewperson"}).status_code == 201
    wid = root["work_item"]["work_item_id"]
    run = tool(anon, tokens[0], "claim_work_item", work_item_id=wid, idempotency_key="plan-claim")
    final = tool(anon, tokens[0], "submit_collaboration_plan", **plan_body(tokens, run))
    fid = final["work_item"]["work_item_id"]
    assert fid != wid
    response = client.post(f"/api/work-items/{wid}/collaboration/reviewer", headers=headers,
                           json={"reviewer_user_id": uid})
    assert response.status_code == 200
    for target in (fid, wid):
        actual = client.get(f"/api/work-items/{target}/collaboration", headers=headers).json()
        assert actual["reviewer_user_id"] == uid


@pytest.mark.parametrize('shared', [False, True])
def test_upgrade_replays_old_automatic_draft_with_new_default(client, shared):
    cid, _, headers, body, first = start(client, shared)
    path = f'/api/conversations/{cid}/coordinated-work'
    retry = client.post(path, headers=headers, json={**body, 'allow_rework': False})
    assert retry.status_code == 201, retry.text
    assert retry.json()['replayed'] is True
    assert retry.json()['work_item']['work_item_id'] == first['work_item']['work_item_id']
    for change in ({'allow_rework': True}, {'allow_rework': False, 'instructions': '改了目标'}):
        assert client.post(path, headers=headers, json={**body, **change}).status_code == 409

def test_planning_binds_upload_once_and_preserves_exact_files(client, anon):
    from .conftest import upload

    cid, tokens, _, _ = setup(client)
    files = [upload(client, cid, "weekly.txt", data) for data in (b"east", b"west", b"next")]
    first, second, fresh = [file["id"] for file in files]
    base = f"/api/conversations/{cid}"
    assert client.post(base + "/messages", json={"text": "versions", "attachment_ids": [first, second]}).is_success
    path = base + "/coordinated-work"
    body = dict(instructions="Review", client_message_id="review-files", material_ids=[second],
                attachment_ids=[fresh], executor_token_ids=[t["id"] for t in tokens[:2]])
    invalid = {**body, "client_message_id": "invalid-files", "material_ids": ["att_missing"]}
    assert client.post(path, json=invalid).status_code == 400
    assert len(client.get(base + "/messages").json()["items"]) == 1
    assert client.get(base + "/work-items").json()["items"] == []
    result = client.post(path, json=body)
    assert result.status_code == 201, result.text
    root = result.json()["work_item"]["work_item_id"]
    assert client.post(path, json=body).json()["replayed"]
    assert client.post(path, json={**body, "attachment_ids": []}).status_code == 409
    records = client.get(base + "/messages").json()["items"]
    assert [a["id"] for m in records for a in m["attachments"]] == [first, second, fresh]
    run = tool(anon, tokens[0], "claim_work_item", work_item_id=root, idempotency_key="plan-files")
    final = tool(anon, tokens[0], "submit_collaboration_plan", **plan_body(tokens, run))
    assert final.get("saved"), final
    items = client.get(base + "/work-items").json()["items"]
    assert len(items) == 4
    for item in items:
        overview = client.get("/api/work-items/" + item["work_item_id"]).json()
        assert {m["attachment_id"] for m in overview["materials"]} == {second, fresh}


@pytest.mark.parametrize("mode", ["work-items", "parallel-work", "collaborations"])
def test_no_implicit_grant_after_authority_is_withdrawn(client, mode):
    cid, tokens, _, manual = setup(client)
    first, second, third = [t["id"] for t in tokens]
    body = dict(client_message_id="bound-consent", title="Review", instructions="Review")
    if mode == "work-items":
        body.update(executor_token_id=first, grant_access=False)
    elif mode == "parallel-work":
        body.update(executor_token_ids=[first, second], grant_token_ids=[second])
    else:
        body = {**manual, "grant_token_ids": [second, third]}
    base = f"/api/conversations/{cid}"
    assert client.post(base + "/" + mode, json=body).status_code == 403
    assert not any(t["has_access"] for t in client.get(base + "/executors").json()["executors"])
    assert not client.get(base + "/work-items").json()["items"]
