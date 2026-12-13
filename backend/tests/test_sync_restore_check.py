from datetime import datetime, timedelta, timezone

from app.db import space_session, tenant_session
from app.models import Export, UploadSession
from app.storage.archives import reconcile_restored_state
from .conftest import new_conversation

def test_reconcile_private_and_shared_data_twice(client, settings):
    now = datetime.now(timezone.utc)
    sid = client.post("/api/spaces",json={"name":"integration shared"}).json()["id"]
    private = new_conversation(client,"private")["id"]
    shared = client.post("/api/conversations",json={"title":"draft"},headers={"X-Convault-Space": str(sid)}).json()["id"]
    for ctx,cid in [(tenant_session(1),private),(space_session(sid),shared)]:
        with ctx as db:
            db.add(UploadSession(user_id=1, conversation_id=cid, declared_size=32, received_bytes=5,
                                 original_name="fixture.pdf",status="pending",expires_at=now+timedelta(days=1)))
            db.add(Export(conversation_id=cid,status="ready",requested_via="web",expires_at=now+timedelta(days=1),
                          snapshot_seq=0,snapshot_at=now,conversation_title="test",message_count=0,attachment_count=0,
                          total_attachment_bytes=0,archive_key="not-present"))
    result=reconcile_restored_state(settings)
    assert result["expired_exports"]==2 and result["expired_uploads"]==2
    second=reconcile_restored_state(settings)
    assert second["expired_exports"]==0 and second["expired_uploads"]==0
