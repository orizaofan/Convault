from io import BytesIO

from PIL import Image

from .conftest import login, new_conversation, provision_user, upload
from .test_live_board import draw, join, submit


def png():
    buffer = BytesIO()
    Image.new('RGB', (20, 12), 'white').save(buffer, 'PNG')
    return buffer.getvalue()


def snapshot(aid):
    return dict(client_message_id='board-post-1', text='试点流程', attachment_ids=[aid],
                board_snapshot=dict(version=1, revisions={'box': 'first'}))


def test_snapshot_uses_selected_revisions_and_survives_board_changes(client):
    cid = new_conversation(client, 'Review')['id']
    path = f'/api/conversations/{cid}/messages'
    with join(client, cid) as (ws, _):
        submit(ws, draw('first'))
        submit(ws, draw('other', 'oval'))
    file = upload(client, cid, 'view.png', png(), 'image/png')
    body = snapshot(file['id'])
    result = client.post(path, json=body)
    assert result.status_code == 201, result.text
    msg = result.json()
    assert msg['board_snapshot'] == dict(version=1, ids=['box'])
    with join(client, cid) as (ws, _):
        submit(ws, draw('revision', base='first'))
        submit(ws, draw('removed', base='revision', remove=True))
    assert client.post(path, json=body).status_code == 200
    assert client.post(path, json={**body, 'text': 'other'}).status_code == 400
    assert client.get(path).json()['items'] == [msg]
    assert client.get(f"/api/attachments/{file['id']}/content").content == png()
    client.delete(f"/api/attachments/{file['id']}").raise_for_status()
    assert 'board_snapshot' not in client.get(path).json()['items'][0]


def test_snapshot_rejects_missing_changed_and_deleted_objects(client):
    cid = new_conversation(client, 'Preview')['id']
    other = new_conversation(client, 'Other')['id']
    path = f'/api/conversations/{cid}/messages'
    body = snapshot(upload(client, cid, 'view.png', png(), 'image/png')['id'])
    with join(client, other) as (ws, _):
        submit(ws, draw('first'))
    assert client.post(path, json=body).status_code == 400
    with join(client, cid) as (ws, _):
        submit(ws, draw('first'))
        assert client.post(path, json={**body, 'board_snapshot':dict(version=99, revisions={'box':'first'})}).status_code == 400
        assert client.post(path, json=snapshot(upload(client, cid, 'file.txt', b'text')['id'])).status_code == 400
        submit(ws, draw('second', base='first'))
        assert client.post(path, json=body).status_code == 400
        submit(ws, draw('gone', base='second', remove=True))
    body['board_snapshot'] = dict(version=3, revisions={'box':'gone'})
    assert client.post(path, json=body).status_code == 400
    assert client.get(path).json()['items'] == []


def test_snapshot_access_tracks_space_membership(client, anon, settings):
    sid = client.post('/api/spaces', json={'name':'Design'}).json()['id']
    h = {'X-Convault-Space': str(sid)}
    cid = client.post('/api/conversations', headers=h, json={'title':'Plan'}).json()['id']
    user = provision_user(settings.database_url, 'reader', 'reader-pass-1234')
    reader = login(anon, password='reader-pass-1234', username='reader')
    members = f'/api/spaces/{sid}/members'
    client.post(members, json={'username':'reader', 'role':'viewer'}).raise_for_status()
    with join(client, cid, sid=sid) as (ws, _):
        submit(ws, draw('first'))
    path = f'/api/conversations/{cid}'
    file = client.post(path+'/uploads?filename=view.png', content=png(), headers={**h, 'Content-Type':'image/png'}).json()
    body = snapshot(file['id'])
    assert reader.post(path+'/messages', headers=h, json=body).status_code == 403
    client.post(path+'/messages', headers=h, json=body).raise_for_status()
    content = f"/api/attachments/{file['id']}/content"
    assert reader.get(content, headers=h).content == png()
    client.delete(f"{members}/{user['id']}").raise_for_status()
    for url in (path+'/messages', content, content.replace('/content','/thumbnail')):
        assert reader.get(url, headers=h).status_code in (401, 403, 404)


def test_snapshot_archived_and_cross_conversation_files(client):
    cid = new_conversation(client, 'Share')['id']
    path = f'/api/conversations/{cid}'
    with join(client, cid) as (ws, _):
        submit(ws, draw('first'))
    other = new_conversation(client, 'Elsewhere')['id']
    foreign = upload(client, other, 'other.png', png(), 'image/png')
    assert client.post(path+'/messages', json=snapshot(foreign['id'])).status_code == 400
    file = upload(client, cid, 'view.png', png(), 'image/png')
    body = snapshot(file['id'])
    client.patch(path, json={'archived': True}).raise_for_status()
    assert client.post(path+'/messages', json=body).status_code == 400
    client.patch(path, json={'archived': False}).raise_for_status()
    client.post(path+'/messages', json=body).raise_for_status()
