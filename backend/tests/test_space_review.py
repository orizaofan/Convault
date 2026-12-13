"""Regression coverage for space cleanup and concurrent invite revocation."""
from concurrent.futures import ThreadPoolExecutor
from threading import Event, current_thread
from datetime import timedelta

import pytest
from sqlalchemy import event, select, text

from app.db import control_session, get_engine, space_activity, space_session
from app import clock
from app.models import Attachment, Export, Job, Space, SpaceMember, StagedObject
from app.provisioner import drop_deleting_space
from app.services import spaces
from app.services.space_cleanup import cleanup_pending_spaces
from app.services.attachments import store_chunks, thumbnail_path
from app.services.conversations import create_conversation, post_message
from app.storage.blobs import LocalBlobStore
from .conftest import provision_user


def test_space_cleanup_retains_records_until_file_retry_succeeds(client, settings, monkeypatch):
    sid = client.post('/api/spaces', json={'name': 'Cleanup'}).json()['id']
    store = LocalBlobStore(settings.blobs_dir, settings.tmp_dir)
    with space_session(sid, allow_inactive=True) as db:
        conv = create_conversation(db, 'Files')
        att = store_chunks(db, settings, store, [b'original'], conversation_id=conv.id,
                           original_name='sample.txt', reported_mime='text/plain', source_kind='web')
        post_message(db, conv.id, 'Keep until cleanup', [att.id])
        aid, key = att.id, att.storage_key
        preview = thumbnail_path(settings, aid)
        preview.parent.mkdir(parents=True, exist_ok=True)
        preview.write_bytes(b'preview')
        export = Export(conversation_id=conv.id, requested_via='web', expires_at=clock.now(),
                        snapshot_seq=1, snapshot_at=clock.now(), conversation_title='Files',
                        message_count=1, attachment_count=1, total_attachment_bytes=8)
        db.add(export)
        db.flush()
        archive = settings.exports_dir / f'{export.id}.zip'
        archive.write_bytes(b'archive')
        partial = settings.exports_dir / f'{export.id}.attempt.zip.part'
        partial.write_bytes(b'partial')
        unfinished = settings.resumable_dir / f's_{sid}' / 'unfinished.part'
        unfinished.parent.mkdir(parents=True)
        unfinished.write_bytes(b'upload')
    assert client.delete(f'/api/spaces/{sid}').status_code == 200
    drop_deleting_space(settings.database_url, sid, f's_{sid}')
    with space_session(sid, allow_inactive=True) as db:
        assert db.get(Attachment, aid) is not None
        assert db.get(Space, sid).status == 'deleting'
    real_delete = store.delete
    def unavailable(_):
        raise OSError('simulated storage failure')
    monkeypatch.setattr(store, 'delete', unavailable)
    assert cleanup_pending_spaces(settings, store)['errors'] == 1
    assert store.exists(key) and preview.exists()
    with space_session(sid, allow_inactive=True) as db:
        assert db.get(Attachment, aid) is not None
        assert db.get(Space, sid).status == 'deleting'
    monkeypatch.setattr(store, 'delete', real_delete)
    assert cleanup_pending_spaces(settings, store)['completed'] == 1
    assert not store.exists(key) and not preview.exists()
    assert not archive.exists() and not partial.exists() and not unfinished.exists()
    assert cleanup_pending_spaces(settings, store)['completed'] == 0
    drop_deleting_space(settings.database_url, sid, f's_{sid}')
    with control_session() as db:
        assert db.get(Space, sid) is None
        assert db.scalar(text('SELECT to_regnamespace(:schema)'), {'schema': f's_{sid}'}) is None


def test_invite_rechecks_issuer_after_waiting_for_space_lock(client, settings):
    issuer = provision_user(settings.database_url, 'issuer', 'member-pass-1234')
    recipient = provision_user(settings.database_url, 'recipient', 'member-pass-1234')
    sid = client.post('/api/spaces', json={'name': 'Concurrent'}).json()['id']
    spaces.add_member_by_username(sid, 1, 'issuer', 'admin')
    invite = spaces.create_invite(sid, issuer['id'])['secret']
    waiting = Event()
    def before_execute(conn, cursor, statement, parameters, context, executemany):
        if current_thread().name.startswith('accept-invite') and 'core.spaces' in statement and 'FOR UPDATE' in statement:
            waiting.set()
    engine = get_engine()
    event.listen(engine, 'before_cursor_execute', before_execute)
    try:
        with ThreadPoolExecutor(max_workers=1, thread_name_prefix='accept-invite') as pool:
            with control_session() as db:
                db.scalar(select(Space).where(Space.id == sid).with_for_update())
                future = pool.submit(spaces.accept_invite, invite, recipient['id'])
                assert waiting.wait(5), 'accept did not reach the space lock'
                db.get(SpaceMember, (sid, issuer['id'])).role = 'member'
            with pytest.raises(spaces.SpaceInviteGone):
                future.result(timeout=5)
    finally:
        event.remove(engine, 'before_cursor_execute', before_execute)
    with control_session() as db:
        assert db.get(SpaceMember, (sid, recipient['id'])) is None


def test_space_cleanup_waits_for_worker_and_remote_deletion(client, settings):
    sid = client.post('/api/spaces', json={'name': 'Staged'}).json()['id']
    store = LocalBlobStore(settings.blobs_dir, settings.tmp_dir)
    with control_session() as db:
        obj = StagedObject(space_id=sid, provider='local', artifact_id='exp_synthetic',
                           object_name='fixture', size_bytes=1, sha256='a'*64,
                           state='uploading', expires_at=clock.now()+timedelta(hours=1))
        job = Job(space_id=sid, kind='stage_upload', payload={}, status='running',
                  locked_until=clock.now()+timedelta(minutes=1))
        db.add_all([obj, job])
        db.flush()
        oid, jid = obj.id, job.id
    client.delete(f'/api/spaces/{sid}')
    assert cleanup_pending_spaces(settings, store)['waiting'] == 1
    with control_session() as db:
        assert db.get(StagedObject, oid).state == 'uploading'
        db.get(Job, jid).status = 'done'
    assert cleanup_pending_spaces(settings, store)['waiting'] == 1
    with control_session() as db:
        assert db.get(StagedObject, oid).state == 'deleting'
        assert db.get(Space, sid).status == 'deleting'
        retry_at = clock.now() + timedelta(minutes=10)
        db.get(StagedObject, oid).next_attempt_at = retry_at
    assert cleanup_pending_spaces(settings, store)['waiting'] == 1
    with control_session() as db:
        assert db.get(StagedObject, oid).next_attempt_at == retry_at
        db.get(StagedObject, oid).state = 'deleted'
    assert cleanup_pending_spaces(settings, store)['completed'] == 1

def test_cleanup_waits_for_inflight_writer_even_after_job_lease_expires(client, settings):
    sid = client.post('/api/spaces', json={'name': 'In flight'}).json()['id']
    store = LocalBlobStore(settings.blobs_dir, settings.tmp_dir)
    with space_activity(sid) as active:
        assert active
        with control_session() as db:
            db.add(Job(space_id=sid, kind='build_export', payload={}, status='running',
                       locked_until=clock.now()-timedelta(seconds=1)))
        assert client.delete(f'/api/spaces/{sid}').status_code == 200
        # Simulate bytes finishing after deletion was requested (between DB commits).
        with space_session(sid, allow_inactive=True) as db:
            conv = create_conversation(db, 'Last upload')
            att = store_chunks(db, settings, store, [b'late original'], conversation_id=conv.id,
                               original_name='late.txt', reported_mime='text/plain', source_kind='web')
            key = att.storage_key
        assert cleanup_pending_spaces(settings, store)['waiting'] == 1
        assert store.exists(key)
        # Already authenticated but not yet started operations must fail closed.
        with space_activity(sid) as later:
            assert not later
    assert cleanup_pending_spaces(settings, store)['completed'] == 1
    assert not store.exists(key)


def test_space_request_holds_lifecycle_lock_until_response(client, settings, monkeypatch):
    from app.main import TenantMiddleware
    from app.db import TenantCtx
    import asyncio

    sid = client.post('/api/spaces', json={'name': 'Request lifetime'}).json()['id']
    store = LocalBlobStore(settings.blobs_dir, settings.tmp_dir)
    monkeypatch.setattr('app.main.resolve_asgi_tenant', lambda *_: TenantCtx(None, f's_{sid}', space_id=sid))
    async def handler(scope, receive, send):
        # No active DB transaction or worker lease; the request itself owns the lock.
        spaces.delete_space(settings, sid, 1)
        assert cleanup_pending_spaces(settings, store)['waiting'] == 1
    asyncio.run(TenantMiddleware(handler, settings)({'type': 'http', 'method': 'POST', 'path': '/api/uploads'}, None, None))
    assert cleanup_pending_spaces(settings, store)['completed'] == 1


def test_space_activity_multiplexes_concurrent_readers_without_idle_in_transaction(client, settings):
    """25 concurrent holders for the same space share one AUTOCOMMIT session lock (zero `idle in transaction`)."""
    from threading import Barrier
    from app.db import _activity_engine

    sid = client.post('/api/spaces', json={'name': 'Burst'}).json()['id']
    store = LocalBlobStore(settings.blobs_dir, settings.tmp_dir)
    workers = 25
    entered = Barrier(workers + 1)
    release = Event()

    def hold():
        with space_activity(sid) as ok:
            assert ok
            entered.wait(timeout=5)
            assert release.wait(timeout=5)

    with ThreadPoolExecutor(max_workers=workers) as pool:
        futs = [pool.submit(hold) for _ in range(workers)]
        entered.wait(timeout=5)
        # All 25 holders multiplex onto a single AUTOCOMMIT connection on _activity_engine.
        assert _activity_engine.pool.checkedout() == 1
        with control_session() as db:
            idle_in_tx = db.scalar(
                text(
                    "SELECT count(*) FROM pg_stat_activity "
                    "WHERE datname = current_database() AND state = 'idle in transaction' AND pid <> pg_backend_pid()"
                )
            )
            assert idle_in_tx == 0
        assert client.delete(f'/api/spaces/{sid}').status_code == 200
        assert cleanup_pending_spaces(settings, store)['waiting'] == 1
        release.set()
        for f in futs:
            f.result(timeout=5)

    assert _activity_engine.pool.checkedout() == 0
    assert cleanup_pending_spaces(settings, store)['completed'] == 1


def test_archived_space_blocks_control_plane_edits_and_non_owner_token_wake(app, client, settings):
    from fastapi.testclient import TestClient
    from .conftest import login

    alice = provision_user(settings.database_url, 'alice_mgr', 'member-pass-1234')
    bob = provision_user(settings.database_url, 'bob_mem', 'member-pass-1234')
    sid = client.post('/api/spaces', json={'name': 'Guarded'}).json()['id']
    assert client.post(f'/api/spaces/{sid}/members', json={'username': 'alice_mgr', 'role': 'admin'}).status_code == 201

    space_hdr = {'X-Convault-Space': str(sid), 'X-CSRF-Token': client.headers['X-CSRF-Token']}
    conv_id = client.post('/api/conversations', json={'title': 'Ops'}, headers=space_hdr).json()['id']
    tok_id = client.post(
        '/api/tokens',
        json={'name': 'Runner'},
        headers=space_hdr,
    ).json()['id']

    # Non-owner (even space admin) cannot manually trigger token wake in a shared space.
    with TestClient(app) as calice:
        login(calice, 'member-pass-1234', username='alice_mgr')
        ahdr = {'X-Convault-Space': str(sid), 'X-CSRF-Token': calice.headers['X-CSRF-Token']}
        assert calice.post(f'/api/tokens/{tok_id}/wake', json={}, headers=ahdr).status_code == 403

    # Archive space -> metadata edits, member additions, invites, and role changes are rejected until restored.
    assert client.patch(f'/api/spaces/{sid}', json={'archived': True}).status_code == 200
    assert client.patch(f'/api/spaces/{sid}', json={'name': 'Renamed while archived'}).status_code == 400
    assert client.post(f'/api/spaces/{sid}/members', json={'username': 'bob_mem', 'role': 'member'}).status_code == 400
    assert client.post(f'/api/spaces/{sid}/invites', json={'role': 'member'}).status_code == 400
    assert client.patch(f'/api/spaces/{sid}/members/{alice["id"]}', json={'role': 'owner'}).status_code == 400

    # Restore -> mutations succeed again.
    assert client.patch(f'/api/spaces/{sid}', json={'archived': False}).status_code == 200
    assert client.post(f'/api/spaces/{sid}/members', json={'username': 'bob_mem', 'role': 'viewer'}).status_code == 201
    assert bob['id'] in [m['user_id'] for m in client.get(f'/api/spaces/{sid}').json()['members']]
