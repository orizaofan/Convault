from datetime import timedelta
from sqlalchemy import select
from app import clock
from app.db import tenant_session
from app.models import Conversation, WorkItem, WorkRun, WorkLink
from .test_topology import test_conversation_topology_parallel_machines_and_dependencies as setup_case

def topology(client):
    with tenant_session(1) as db:
        cid = db.scalar(select(Conversation.id))
    return client.get(f'/api/conversations/{cid}/topology').json()

def test_expired_runs_are_not_executing(client, anon):
    setup_case(client, anon)
    with tenant_session(1) as db:
        for r in db.scalars(select(WorkRun)):
            r.lease_expires_at = clock.now() - timedelta(seconds=1)
    result = topology(client)
    assert result['counts']['executing_machines'] == 0, result['counts']
    assert all(m['state'] == 'stalled' for m in result['machines'] if m['name'] in ('cloud-runner', 'mac-studio'))
    assert all(g['executing_machine_count'] == 0 for g in result['task_groups'])

def test_open_tasks_survive_history_limit(client, anon):
    setup_case(client, anon)
    with tenant_session(1) as db:
        cid = db.scalar(select(Conversation.id))
        for i in range(50):
            db.add(WorkItem(conversation_id=cid, title=f'Completed {i}', status='completed',
                created_by={'kind':'user'}, updated_at=clock.now()+timedelta(seconds=1)))
    result = topology(client)
    assert result['counts']['open_groups'] == 2, result['counts']

def test_group_links_retain_blocked_sibling(client, anon):
    setup_case(client, anon)
    with tenant_session(1) as db:
        first = db.scalar(select(WorkLink))
        source = db.get(WorkItem, first.source_work_item_id)
        sibling = db.scalar(select(WorkItem).where(WorkItem.parallel_group_id == source.parallel_group_id, WorkItem.id != source.id))
        source.status = 'completed'
        db.add(WorkLink(work_item_id=first.work_item_id, source_work_item_id=sibling.id,
            kind='depends_on', created_at=clock.now()+timedelta(seconds=1)))
    result = topology(client)
    links = [l for g in result['task_groups'] for l in g['links']]
    assert any(l['blocked'] for l in links), links


def test_old_parallel_siblings_and_transitive_dependencies_survive(client):
    from .conftest import new_conversation
    cid = new_conversation(client, 'Closure')['id']
    old = clock.now() - timedelta(days=10)
    with tenant_session(1) as db:
        def item(title, status, group=None):
            w = WorkItem(conversation_id=cid, title=title, status=status,
                         parallel_group_id=group, created_by={'kind': 'user'},
                         created_at=old, updated_at=old)
            db.add(w)
            db.flush()
            return w
        root = item('root', 'completed')
        left = item('left', 'completed', 'parallel')
        right = item('right', 'completed', 'parallel')
        target = item('open target', 'pending')
        expected = {root.id, left.id, right.id, target.id}
        db.add_all([WorkLink(work_item_id=target.id, source_work_item_id=left.id, kind='depends_on'),
                    WorkLink(work_item_id=right.id, source_work_item_id=root.id, kind='depends_on')])
        for i in range(50):
            db.add(WorkItem(conversation_id=cid, title=f'history {i}', status='completed', created_by={'kind': 'user'}))
    result = topology(client)
    assert expected <= {b['work_item_id'] for g in result['task_groups'] for b in g['branches']}
    group = next(g for g in result['task_groups'] if g['group_id'] == 'parallel')
    assert group['total_branch_count'] == group['completed_branch_count'] == 2


def test_topology_respects_personal_and_shared_space_boundaries(client, anon):
    from .conftest import new_conversation
    personal = new_conversation(client, 'Private')['id']
    sid = client.post('/api/spaces', json={'name': 'Topology space'}).json()['id']
    headers = {'X-Convault-Space': str(sid)}
    response = client.post('/api/conversations', json={'title': 'Shared'}, headers=headers)
    assert response.status_code == 201, response.text
    shared = response.json()['id']
    assert client.get(f'/api/conversations/{shared}/topology', headers=headers).status_code == 200
    assert client.get(f'/api/conversations/{personal}/topology', headers=headers).status_code == 404
    assert client.get(f'/api/conversations/{shared}/topology').status_code == 404
    assert anon.get(f'/api/conversations/{personal}/topology').status_code == 401
