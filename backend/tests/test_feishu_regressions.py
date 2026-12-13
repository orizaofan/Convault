import json

import pytest

from app.db import tenant_session, control_session
from app.models import ImConnection, Job
from app.messaging import feishu_notify as fs
from .conftest import new_conversation
from .test_feishu_notify import paired
from .test_feishu_pilot import envelope


@pytest.fixture(autouse=True)
def isolated_token_cache():
    fs._token_cache.clear()
    yield
    fs._token_cache.clear()


@pytest.mark.parametrize("change", ["disable_notice", "unbind", "disable_user", "archive", "expire"])
def test_revocation_during_token_fetch_prevents_message(client, settings, monkeypatch, change):
    fs._token_cache.clear()
    uid, iid, path = paired(client)
    cid = new_conversation(client, 'Receipt')['id']
    with tenant_session(uid) as db:
        fs.queue(db, uid, 'receipt', cid, 'race')
        db.flush()
        payload = db.query(Job).filter(Job.kind == fs.JOB_KIND).one().payload
    sends = []

    class Response:
        status_code = 200
        def json(self):
            return {'code': 0, 'tenant_access_token': 'test-token', 'expire': 7200}

    def post(url, **kwargs):
        if 'tenant_access_token' in url:
            # User receives a successful revocation response before any message HTTP starts.
            if change == "disable_notice":
                response = client.put(path, json={'enabled': False})
                assert response.status_code == 200, response.text
            elif change == "unbind":
                response = client.delete(f'/api/im/feishu/{iid}/pair')
                assert response.status_code == 200, response.text
            elif change == "disable_user":
                from app.models import User
                from app import clock
                with control_session() as db:
                    db.get(User, uid).disabled_at = clock.now()
            elif change == "archive":
                from app.models import Conversation
                from app import clock
                with tenant_session(uid) as db:
                    db.get(Conversation, cid).archived_at = clock.now()
            else:
                payload['expires'] = 0
        else:
            sends.append(url)
        return Response()

    monkeypatch.setattr(fs.requests, 'post', post)
    with tenant_session(uid):
        fs.deliver(settings, payload)
    assert sends == [], 'A message was dispatched after revocation completed'


def test_retry_after_inbox_deletion_does_not_restore_old_message(client, anon):
    uid, iid, _ = paired(client)
    r = client.post('/api/conversations', json={'title': 'Inbox', 'private': True})
    assert r.status_code == 201, r.text
    cid = r.json()['id']
    with control_session() as db:
        c = db.get(ImConnection, iid)
        c.config = {**c.config, 'cid': cid}
    data = {
        'schema': '2.0',
        'header': dict(app_id='cli_notice', tenant_key='tenant', token='v'*32,
                       event_type='im.message.receive_v1', event_id='same-event'),
        'event': {
            'sender': dict(sender_type='user', sender_id={'open_id': 'open-user'}, tenant_key='tenant'),
            'message': dict(chat_type='p2p', chat_id='private-chat', message_type='text',
                            message_id='same-message', create_time='2', content=json.dumps({'text':'Saved once'})),
        },
    }
    headers, raw = envelope(data, key=b'k'*32)
    response = anon.post(f'/api/im/webhooks/{iid}', content=raw, headers=headers)
    assert response.status_code == 200, response.text
    assert len(client.get(f'/api/conversations/{cid}/messages').json()['items']) == 1
    response = client.delete(f'/api/conversations/{cid}')
    assert response.status_code == 200, response.text
    response = anon.post(f'/api/im/webhooks/{iid}', content=raw, headers=headers)
    assert response.status_code == 200, response.text
    with control_session() as db:
        after = db.get(ImConnection, iid).config['cid']
    assert after == cid, 'A duplicate callback recreated the deleted inbox'

    # A genuinely new event recreates the inbox once; retries of either event remain harmless.
    data['event']['message'].update(message_id='new-message', create_time='3')
    fresh_headers, fresh_raw = envelope(data, key=b'k'*32)
    response = anon.post(f'/api/im/webhooks/{iid}', content=fresh_raw, headers=fresh_headers)
    assert response.status_code == 200, response.text
    with control_session() as db:
        new_cid = db.get(ImConnection, iid).config['cid']
        assert new_cid != cid
    for h, body in [(headers, raw), (fresh_headers, fresh_raw)]:
        response = anon.post(f'/api/im/webhooks/{iid}', content=body, headers=h)
        assert response.status_code == 200, response.text
    messages = client.get(f'/api/conversations/{new_cid}/messages').json()['items']
    assert len(messages) == 1
    assert messages[0]['source']['external_message_id'] == 'new-message'
    with control_session() as db:
        assert db.query(Job).filter(Job.kind == fs.JOB_KIND).count() == 2


def test_membership_revoked_during_token_fetch(client, settings, monkeypatch):
    from app.db import space_session
    from app.models import SpaceMember
    fs._token_cache.clear()
    uid, iid, _ = paired(client)
    sid = client.post('/api/spaces', json={'name':'Notice revocation'}).json()['id']
    cid = client.post('/api/conversations', headers={'X-Convault-Space': str(sid)},
                      json={'title':'Shared'}).json()['id']
    with space_session(sid, actor_user_id=uid) as db:
        fs.queue(db, uid, 'receipt', cid, 'member-race')
        db.flush()
        payload = db.query(Job).filter(Job.kind == fs.JOB_KIND).one().payload
    class Response:
        status_code = 200
        def json(self): return {'code':0, 'tenant_access_token':'token', 'expire':7200}
    def post(url, **kw):
        assert 'tenant_access_token' in url, 'Sent a notice after membership removal'
        with control_session() as db:
            db.delete(db.get(SpaceMember, (sid, uid)))
        return Response()
    monkeypatch.setattr(fs.requests, 'post', post)
    with space_session(sid):
        fs.deliver(settings, payload)
