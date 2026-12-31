"""File transfers: preserving a declared set of original files into one conversation, resumably.

The manifest (FileTransfer + items) records what was intended: each file's original path, size,
SHA-256 and whether it is selected (excluded items keep their reason; undecided items are not sent).
Progress lives in the existing upload sessions (services/uploads.py); bytes travel over HTTP with a
short-lived per-upload capability, so the client's file-reading program never needs the MCP token.

continue_transfer is the one repeatable step, safe after lost responses:
  1. record problems the client reports (a source file missing or unreadable) and requested retries;
  2. finalize sessions whose bytes all arrived (the server re-reads the file: size + SHA-256);
  3. attach verified files to the conversation, in messages written by the server (idempotent);
  4. open sessions for the next waiting items (bounded by the token's open-upload limit) and
     issue fresh capabilities for every session of this caller still receiving bytes.
Agents may change: any token that may write files and messages in the conversation can continue a
transfer, and takes over uploads another agent left idle for 10 minutes, keeping their bytes.
An item counts as stored only once its verified attachment is part of a message in this conversation.
Items are never matched across paths or conversations: identical bytes at two paths are two files.
"""

from __future__ import annotations

from ..security import token_permissions

import hashlib
import re
import unicodedata
from datetime import timedelta
from typing import Any

from sqlalchemy import func, select
from sqlalchemy.orm import Session

from .. import clock
from ..config import Settings
from ..db import session_scope
from ..models import Attachment, FileTransfer, FileTransferItem, UploadSession
from ..security.permissions import APPEND_MESSAGES, UPLOAD_ATTACHMENTS, PermissionDenied
from ..storage.blobs import BlobStore
from . import recorder as rec_svc
from . import uploads as up_svc
from .attachments import QuotaExceeded
from .conversations import Invalid, NotFound, iso
from .exports import TooBusy

SHA_RE = re.compile(r"^[0-9a-f]{64}$")
MAX_ITEMS = 2000
MAX_PATH = 2000
OPEN_STATES = ("waiting", "sending", "verified")
STORED = "attached"
ATTACH_BATCH = 20  # files per server-written message
ADOPT_AFTER_SECONDS = 600  # another agent may take over an upload idle this long


# ------------------------------------------------------------------ declare


def _clean_items(settings: Settings, items: list[dict[str, Any]]) -> list[dict[str, Any]]:
    if not isinstance(items, list) or not items:
        raise Invalid("items must be a non-empty list of {path, size_bytes, sha256, selected?, exclusion_reason?}")
    if len(items) > MAX_ITEMS:
        raise Invalid(f"at most {MAX_ITEMS} items per transfer")
    out, seen = [], set()
    for i, it in enumerate(items):
        if not isinstance(it, dict):
            raise Invalid(f"items[{i}] must be an object")
        path = unicodedata.normalize("NFC", str(it.get("path") or "")).strip()
        if not path or len(path) > MAX_PATH or any(unicodedata.category(c) == "Cc" for c in path):
            raise Invalid(f"items[{i}].path must be the file's original path (1-{MAX_PATH} printable characters)")
        if path in seen:
            raise Invalid(f"items[{i}].path {path!r} is listed twice")
        seen.add(path)
        size = it.get("size_bytes")
        if not isinstance(size, int) or isinstance(size, bool) or size < 0 or size > settings.max_upload_bytes:
            raise Invalid(f"items[{i}].size_bytes must be 0..{settings.max_upload_bytes} (the per-file limit)")
        sha = str(it.get("sha256") or "").strip().lower()
        if not SHA_RE.match(sha):
            raise Invalid(f"items[{i}].sha256 must be the file's SHA-256 (64 hexadecimal characters)")
        selected = it.get("selected", True)
        if selected not in (True, False, None):
            raise Invalid(f"items[{i}].selected must be true, false or null (undecided)")
        reason = (str(it.get("exclusion_reason") or "").strip() or None)
        if selected is False and not reason:
            raise Invalid(f"items[{i}] is excluded: give exclusion_reason so the exclusion can be disclosed")
        out.append({"path": path, "size_bytes": size, "sha256": sha, "selected": selected,
                    "exclusion_reason": reason[:2000] if reason else None})
    return out


def _writer(db: Session, token_id: str, conversation_id: str):  # noqa: ANN202
    tok = rec_svc.writer_token(db, token_id, UPLOAD_ATTACHMENTS)
    if APPEND_MESSAGES not in token_permissions(db, tok):
        raise PermissionDenied("this token does not have the 'append_messages' permission, which attaching "
                               "files to the conversation needs. " + rec_svc.NOT_SAVED)
    rec_svc._scoped_conversation(db, tok, conversation_id)
    from .agent_access import recorder_run
    recorder_run(db, rec_svc._token_principal(db, tok), conversation_id)
    return tok


def declare(db: Session, settings: Settings, conversation_id: str, label: str, items: list[dict[str, Any]], *,
            token_id: str | None, source_note: str | None = None) -> FileTransfer:
    """Create the transfer, or merge into the one with this label: new paths are added, an existing
    path keeps its record (its size and SHA-256 cannot change once declared; its selection can, until
    it is stored). Paths left out of a later call are kept, never removed."""
    label = " ".join((label or "").split())[:300]
    if not label:
        raise Invalid("label is required: a short name for this set of files (the same label resumes it)")
    clean = _clean_items(settings, items)
    t = db.scalar(select(FileTransfer).where(FileTransfer.conversation_id == conversation_id,
                                             FileTransfer.label == label).with_for_update())
    if t is None:
        t = FileTransfer(conversation_id=conversation_id, label=label, created_by_token_id=token_id,
                         source_note=source_note)
        db.add(t)
        db.flush()
    have = {i.path: i for i in db.scalars(select(FileTransferItem).where(FileTransferItem.transfer_id == t.id))}
    pos = max((i.position for i in have.values()), default=0)
    conflicts = []
    for it in clean:
        cur = have.get(it["path"])
        if cur is None:
            pos += 1
            db.add(FileTransferItem(transfer_id=t.id, position=pos, path=it["path"], size_bytes=it["size_bytes"],
                                    sha256=it["sha256"], selected=it["selected"],
                                    exclusion_reason=it["exclusion_reason"], state=_initial(it["selected"]),
                                    updated_at=clock.now()))
            continue
        if (cur.size_bytes, cur.sha256) != (it["size_bytes"], it["sha256"]):
            conflicts.append(it["path"])
            continue
        if cur.state != STORED and (cur.selected, cur.exclusion_reason) != (it["selected"], it["exclusion_reason"]):
            cur.selected, cur.exclusion_reason = it["selected"], it["exclusion_reason"]
            if cur.upload_session_id is None:
                cur.state = _initial(it["selected"])
            cur.updated_at = clock.now()
    if conflicts:
        raise Invalid(f"{len(conflicts)} path(s) were declared earlier with a different size or SHA-256 "
                      f"(first: {conflicts[0]!r}). The file changed since it was listed: use a new label for the new "
                      "version, or keep the original. Nothing was changed.")
    t.updated_at = clock.now()
    db.flush()
    return t


def _initial(selected: bool | None) -> str:
    return "waiting" if selected else "excluded" if selected is False else "undecided"


def start(settings: Settings, store: BlobStore, token_id: str, *, conversation_id: str, label: str,
          items: list[dict[str, Any]]) -> dict[str, Any]:
    with session_scope() as db:
        _writer(db, token_id, conversation_id)
        t = declare(db, settings, conversation_id, label, items, token_id=token_id)
        tid = t.id
    return continue_transfer(settings, store, token_id, tid)


# ----------------------------------------------------------------- continue


def _load(db: Session, token_id: str, transfer_id: str, *, lock: bool = False) -> FileTransfer:
    q = select(FileTransfer).where(FileTransfer.id == transfer_id)
    t = db.scalar(q.with_for_update() if lock else q)
    if t is None:
        raise NotFound(f"transfer {transfer_id} not found")
    _writer(db, token_id, t.conversation_id)  # NotFound when out of scope
    return t


def _items(db: Session, t: FileTransfer) -> list[FileTransferItem]:
    return list(db.scalars(select(FileTransferItem).where(FileTransferItem.transfer_id == t.id)
                           .order_by(FileTransferItem.position).with_for_update()))


def continue_transfer(settings: Settings, store: BlobStore, token_id: str, transfer_id: str, *,
                      problems: list[dict[str, Any]] | None = None, retry_paths: list[str] | None = None,
                      ) -> dict[str, Any]:
    # 1. Reconcile items with their sessions; record reported problems and retries.
    finalize_ids: list[str] = []
    with session_scope() as db:
        t = _load(db, token_id, transfer_id, lock=True)
        items = _items(db, t)
        by_path = {i.path: i for i in items}
        for pr in problems or []:
            it = by_path.get(str((pr or {}).get("path") or ""))
            if it is None:
                raise Invalid(f"problem for an unknown path {pr!r}: use the paths as declared in this transfer")
            kind = pr.get("status")
            if kind not in ("missing_source", "failed"):
                raise Invalid("problem status must be 'missing_source' (the original is not accessible) or 'failed'")
            if it.state != STORED:
                it.state, it.problem = kind, (str(pr.get("detail") or "") or kind)[:2000]
                it.updated_at = clock.now()
        for path in retry_paths or []:
            it = by_path.get(path)
            if it is not None and it.state in ("missing_source", "failed") and it.selected:
                it.state, it.problem, it.upload_session_id = "waiting", None, None
                it.updated_at = clock.now()
        for it in items:
            _reconcile(db, it)
            s = db.get(UploadSession, it.upload_session_id) if it.upload_session_id else None
            if s is not None and s.token_id != token_id:
                _adopt(db, s, token_id)
            if (s is not None and s.status == "pending" and s.token_id == token_id
                    and s.received_bytes == s.declared_size and not s.writer_lease):
                finalize_ids.append(s.id)
    # 2. Verify complete uploads (each in its own transaction; failures are recorded on the item).
    with session_scope() as db:
        p = rec_svc._token_principal(db, rec_svc.writer_token(db, token_id, UPLOAD_ATTACHMENTS))
    for uid in finalize_ids:
        try:
            up_svc.finalize(settings, store, p, uid)
        except (Invalid, QuotaExceeded):
            pass  # the session is now "failed" with the reason; _reconcile reports it
    # 3. Attach verified files of this caller, in small messages written by the server.
    with session_scope() as db:
        t = _load(db, token_id, transfer_id)
        ready = []
        for it in _items(db, t):
            _reconcile(db, it)
            if it.state == "verified":
                s = db.get(UploadSession, it.upload_session_id)
                if s is not None and s.token_id == token_id:
                    ready.append((it.position, it.path, s.id, it.size_bytes))
        total_selected = sum(1 for i in _items(db, t) if i.selected)
        conversation_id, label = t.conversation_id, t.label
    for n in range(0, len(ready), ATTACH_BATCH):
        batch = ready[n:n + ATTACH_BATCH]
        ids = [b[2] for b in batch]
        key = "trf." + hashlib.sha256((transfer_id + ":" + ",".join(ids)).encode()).hexdigest()[:40]
        lines = "\n".join(f"- {b[1]}（{b[3]} 字节）" for b in batch)
        text = f"文件转存「{label}」：本条附上 {len(batch)} 个原始文件（清单共 {total_selected} 个）。\n{lines}"
        try:
            rec_svc.append_message(settings, token_id, conversation_id=conversation_id, text=text, upload_ids=ids,
                                   author_label=None, idempotency_key=key)
        except (Invalid, TooBusy):
            break  # e.g. message rate limit: the files stay verified; the next call attaches them
    # 4. Open the next sessions and issue capabilities.
    with session_scope() as db:
        tok = rec_svc.writer_token(db, token_id, UPLOAD_ATTACHMENTS)
        p = rec_svc._token_principal(db, tok)
        t = _load(db, token_id, transfer_id, lock=True)
        items = _items(db, t)
        for it in items:
            _reconcile(db, it)
        open_n = int(db.scalar(select(func.count()).where(UploadSession.token_id == token_id,
                                                          UploadSession.status.in_(up_svc.OPEN))) or 0)
        slots = max(0, settings.recorder_max_open_uploads - open_n)
        for it in items:
            if slots <= 0:
                break
            if it.state == "waiting" and it.selected and it.upload_session_id is None:
                s = up_svc.create_session(db, settings, p, conversation_id=t.conversation_id,
                                          filename=it.path, size_bytes=it.size_bytes, sha256=it.sha256,
                                          mime_type=None)
                it.upload_session_id, it.state, it.problem, it.updated_at = s.id, "sending", None, clock.now()
                slots -= 1
        send = []
        for it in items:
            s = db.get(UploadSession, it.upload_session_id) if it.upload_session_id else None
            if it.state == "sending" and s is not None and s.status == "pending" and s.token_id == token_id:
                cap = up_svc.issue_capability(db, settings, s)
                send.append({"item_id": it.id, "path": it.path, "upload_id": s.id, "size_bytes": it.size_bytes,
                             "sha256": it.sha256, "received_bytes": s.received_bytes,
                             "authorization": f"Bearer {cap['value']}", "capability_expires_at": cap["expires_at"]})
        t.updated_at = clock.now()
        out = summary(db, settings, t, items)
        out["send"] = send
        out["helper_plan"] = _plan(settings, t, send) if send else None
        out["next_step"] = _next_step(out)
        return out


def _adopt(db: Session, s: UploadSession, token_id: str) -> None:
    """Another agent continues the transfer: an upload left idle by its first agent (gone, or its chat
    lost) moves to the caller with its confirmed bytes. The caller already passed the same checks
    (valid token, upload permission, conversation in scope); the earlier capability stops working."""
    if s.status not in up_svc.OPEN or s.writer_lease:
        return
    last = s.updated_at or s.created_at
    if clock.now() - last < timedelta(seconds=ADOPT_AFTER_SECONDS):
        return
    s.token_id, s.updated_at = token_id, clock.now()
    up_svc.revoke_capabilities(db, s.id)


def _reconcile(db: Session, it: FileTransferItem) -> None:
    """Bring an item's state in line with its upload session and attachment."""
    if it.state == STORED:
        a = db.get(Attachment, it.attachment_id) if it.attachment_id else None
        if a is None or a.status != "bound":
            it.problem = "removed from the conversation after it was stored"
        return
    if it.upload_session_id is None:
        if it.state == "sending":
            it.state = "waiting"
        return
    s = db.get(UploadSession, it.upload_session_id)
    if s is not None:
        up_svc._expire_if_due(s)
    if s is None or s.status in ("cancelled", "expired"):
        # The session ended before the file was verified: send this file again (its bytes are gone).
        it.upload_session_id, it.updated_at = None, clock.now()
        if it.state not in ("missing_source", "failed"):
            it.state = "waiting" if it.selected else _initial(it.selected)
        return
    if s.status == "failed":
        it.state, it.problem = "failed", s.error
        it.upload_session_id, it.updated_at = None, clock.now()
        return
    if s.status == "attached":
        a = db.get(Attachment, s.attachment_id) if s.attachment_id else None
        if a is not None and a.conversation_id == db.get(FileTransfer, it.transfer_id).conversation_id:
            it.state, it.attachment_id, it.message_id, it.problem = STORED, a.id, a.message_id, None
            it.updated_at = clock.now()
        return
    if s.status == "ready":
        it.state, it.attachment_id = "verified", s.attachment_id
        return
    if it.state not in ("missing_source", "failed"):
        it.state = "sending"


# ------------------------------------------------------------------ views


def summary(db: Session, settings: Settings, t: FileTransfer, items: list[FileTransferItem] | None = None,
            *, with_items: bool = True) -> dict[str, Any]:
    items = items if items is not None else list(db.scalars(
        select(FileTransferItem).where(FileTransferItem.transfer_id == t.id).order_by(FileTransferItem.position)))
    sessions = {s.id: s for s in db.scalars(select(UploadSession).where(
        UploadSession.id.in_([i.upload_session_id for i in items if i.upload_session_id])))} if items else {}
    counts = {k: 0 for k in ("selected", "stored", "verified_not_attached", "sending", "waiting", "missing_source",
                             "failed", "excluded", "undecided", "removed_after_storing")}
    for i in items:
        if i.selected:
            counts["selected"] += 1
        if i.state == STORED:
            counts["removed_after_storing" if i.problem else "stored"] += 1
        elif i.state == "verified":
            counts["verified_not_attached"] += 1
        elif i.state in counts:
            counts[i.state] += 1
    done = counts["selected"] > 0 and counts["stored"] + counts["removed_after_storing"] == counts["selected"]
    line = (f"Text saved. Files: {counts['stored']} of {counts['selected']} stored. "
            + ("Transfer complete." if done else "Transfer incomplete."))
    extra = [f"{counts[k]} {k.replace('_', ' ')}" for k in ("missing_source", "failed", "undecided", "excluded")
             if counts[k]]
    out: dict[str, Any] = {
        "transfer_id": t.id, "conversation_id": t.conversation_id, "label": t.label,
        "complete": done, "status": line + (f" ({', '.join(extra)})" if extra else ""), "counts": counts,
        "source_note": t.source_note, "updated_at": iso(t.updated_at),
        "web_url": rec_svc.web_url(settings, t.conversation_id),
    }
    if with_items:
        out["items"] = [_item(i, sessions.get(i.upload_session_id)) for i in items]
    return out


def _item(i: FileTransferItem, s: UploadSession | None) -> dict[str, Any]:
    d: dict[str, Any] = {"item_id": i.id, "path": i.path, "size_bytes": i.size_bytes, "sha256": i.sha256,
                         "selected": i.selected, "state": i.state}
    if i.exclusion_reason:
        d["exclusion_reason"] = i.exclusion_reason
    if i.problem:
        d["problem"] = i.problem
    if s is not None and i.state in ("sending", "verified"):
        d.update(upload_id=s.id, received_bytes=s.received_bytes)
    if i.attachment_id and i.state in (STORED, "verified"):
        d["attachment_id"] = i.attachment_id
    if i.message_id and i.state == STORED:
        d["message_id"] = i.message_id
    return d


def _plan(settings: Settings, t: FileTransfer, send: list[dict[str, Any]]) -> dict[str, Any]:
    from .downloads import AGENT_HEADERS

    return {"convault_transfer_plan": 1, "server": settings.public_base_url, "transfer_id": t.id,
            "user_agent": AGENT_HEADERS["User-Agent"], "chunk_bytes": settings.upload_chunk_bytes,
            "max_chunk_bytes": settings.upload_max_chunk_bytes,
            "items": [{k: x[k] for k in ("item_id", "path", "upload_id", "size_bytes", "sha256", "authorization")}
                      for x in send]}


def _next_step(out: dict[str, Any]) -> str:
    c = out["counts"]
    if out["complete"]:
        return "all selected files are stored in the conversation; report the status line to the user"
    if out["send"]:
        return ("send the bytes of each file in `send`, then call continue_file_transfer(transfer_id) again; repeat "
                "until complete. See `how_to_send` in the tool description (or run the helper with helper_plan). "
                "If a file cannot be read, report it with problems=[{path, status:'missing_source', detail}]")
    if c["verified_not_attached"]:
        return "call continue_file_transfer again shortly to attach the verified files (message rate limit)"
    if c["waiting"]:
        return ("this token has too many open uploads; finish or cancel them, then call continue_file_transfer again")
    return ("nothing is left to send. Remaining items need attention: missing or failed sources (fix, then pass "
            "retry_paths) or undecided items (ask the user only about those)")


def for_conversation(db: Session, settings: Settings, conversation_id: str) -> list[dict[str, Any]]:
    """Transfer summaries for the web app (no items, no secrets)."""
    ts = db.scalars(select(FileTransfer).where(FileTransfer.conversation_id == conversation_id)
                    .order_by(FileTransfer.created_at))
    return [summary(db, settings, t, with_items=False) for t in ts]


def get(settings: Settings, token_id: str, transfer_id: str | None, conversation_id: str | None) -> dict[str, Any]:
    with session_scope() as db:
        if transfer_id:
            return summary(db, settings, _load(db, token_id, transfer_id))
        if not conversation_id:
            raise Invalid("give transfer_id, or conversation_id to list its transfers")
        _writer(db, token_id, conversation_id)
        return {"transfers": for_conversation(db, settings, conversation_id)}
