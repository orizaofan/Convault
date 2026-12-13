"""Worker-owned, retryable space deletion. Keep DB records until all bytes are gone.

The provisioner has no data mount: it may drop only cleanup_complete schemas.
"""
from pathlib import Path
import logging
import shutil

from sqlalchemy import select

from .. import clock
from ..config import Settings
from ..db import control_session, space_activity, space_session, validate_tenant_schema
from ..models import Attachment, Export, Job, Space, StagedObject
from ..staging.service import request_delete
from ..storage.blobs import BlobStore
from .exports import archive_path

log = logging.getLogger(__name__)


def _remove_space_directory(root: Path, schema: str) -> None:
    validate_tenant_schema(schema)
    parent = root.resolve()
    target = root / schema
    # Never follow a substituted directory outside this storage root.
    if target.is_symlink() or target.resolve().parent != parent:
        raise OSError(f"unsafe space directory: {target}")
    if target.exists():
        shutil.rmtree(target)


def cleanup_pending_spaces(settings: Settings, store: BlobStore) -> dict[str, int]:
    result = {"completed": 0, "waiting": 0, "errors": 0}
    with control_session() as db:
        pending = list(db.execute(select(Space.id, Space.tenant_schema)
                                 .where(Space.status == "deleting")))
    for sid, schema in pending:
        try:
            with space_activity(sid, deleting=True) as exclusive:
                if not exclusive:
                    result["waiting"] += 1
                    continue
                with space_session(sid, schema, allow_inactive=True) as db:
                    space = db.scalar(select(Space).where(Space.id == sid)
                                      .with_for_update(skip_locked=True))
                    if space is None or space.status != "deleting":
                        continue
                    # A live worker may still be writing files. No new jobs are eligible
                    # after the space becomes deleting; wait for existing leases to end.
                    if db.scalar(select(Job.id).where(Job.space_id == sid, Job.status == "running",
                                                     Job.locked_until > clock.now()).limit(1)):
                        result["waiting"] += 1
                        continue
                    remote = list(db.scalars(select(StagedObject).where(
                        StagedObject.space_id == sid, StagedObject.state != "deleted")))
                    for obj in remote:
                        if obj.state == "deleting":
                            continue  # Preserve the deletion worker's lease and retry backoff.
                        # A crashed uploading job cannot be reclaimed for a deleted
                        # space. Its deterministic remote ref still permits cleanup.
                        if obj.state == "uploading":
                            obj.state = "pending"
                        request_delete(db, obj.id, reason="space_deleted")
                    if remote:
                        result["waiting"] += 1
                        continue
                    # Keep every row on errors, including failures after some unlinks.
                    # Deleting an already absent file is safe on the following pass.
                    for att in db.scalars(select(Attachment)):
                        store.delete(att.storage_key)
                        if store.exists(att.storage_key):
                            raise OSError("attachment still present after delete")
                    for export in db.scalars(select(Export)):
                        archive_path(settings, export.id).unlink(missing_ok=True)
                        (settings.exports_dir / f"{export.id}.zip.part").unlink(missing_ok=True)
                        for part in settings.exports_dir.glob(f"{export.id}.*.zip.part"):
                            part.unlink(missing_ok=True)
                    _remove_space_directory(settings.derived_dir, schema)
                    _remove_space_directory(settings.resumable_dir, schema)
                    space.status = "cleanup_complete"
                result["completed"] += 1
        except Exception:
            result["errors"] += 1
            log.exception("space %s cleanup failed; records retained for retry", sid)
    return result
