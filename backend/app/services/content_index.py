"""Content index: searchable text extracted from attachments (PDF, DOCX, TXT/Markdown, images via OCR).

Only on request. Uploading stores the original file and nothing else; the web user starts
indexing per conversation (建立内容索引 / 更新索引) or per file (重试). Every file then gets its own
`index_attachment` job, run by the `indexer` worker (a separate container with its own CPU and
memory limits), which starts one extraction process per file (app/extraction.py): clean
environment without credentials, address-space / CPU / file-size limits, a wall-clock deadline,
and it is killed when the run is cancelled or the file is deleted. Nothing leaves the server.

Consistency rules
-----------------
* Each request gives the file's AttachmentContent row a fresh `run_id`; only the job carrying that
  id may write a result, and only while the row is still `processing` (not cancelled) and the
  attachment is still a sent, undeleted file of an undeleted conversation. The final write holds
  FOR SHARE on the attachment row, which conflicts with the FOR UPDATE that deletion takes, so a
  deletion either happens first (the result is discarded) or after (search excludes the file at
  once, the purge removes the text with the attachment row via ON DELETE CASCADE).
* Search uses chunks only while `chunks_sha256` equals the attachment's sha256, and only for bound
  attachments of readable conversations, so deleted sources disappear from results immediately.
* A queued, cancelled or failed re-run keeps the previous text searchable until it is replaced
  in one transaction; a request for a file that is already queued or running adds no work.
* Worker restarts: the job lease expires and the job is re-claimed (attempts are counted on the
  row; after MAX_ATTEMPTS the file is marked failed). Rows whose job vanished are failed by
  `reconcile`.
"""

from __future__ import annotations

import json
import logging
import os
import queue
import re
import signal
import subprocess
import threading
import time
from collections import Counter
from dataclasses import dataclass, field
from datetime import timedelta
from pathlib import Path
from typing import Any, Callable

from sqlalchemy import delete, insert, select, text, update
from sqlalchemy.orm import Session

from .. import clock
from ..child_process import ChildLimits, ChildMemoryExceeded, kill_group, limited_child
from ..config import Settings
from ..db import session_scope
from ..jobs import enqueue
from ..models import Attachment, AttachmentContent, AttachmentTextChunk, Conversation, WorkerHeartbeat, new_id
from ..storage.blobs import BlobMissing, BlobStore
from .conversations import Invalid, NotFound, get_conversation, iso

log = logging.getLogger(__name__)

EXTRACTOR_VERSION = 2  # bump when extraction improves: indexed files are then offered for 更新索引
MAX_ATTEMPTS = 3
JOB_KIND = "index_attachment"
ACTIVE = ("queued", "processing")
DOCX_MIME = "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
PPTX_MIME = "application/vnd.openxmlformats-officedocument.presentationml.presentation"
XLSX_MIME = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
IMAGE_KINDS = {"image/png": "image/png", "image/jpeg": "image/jpeg", "image/webp": "image/webp",
               "image/bmp": "image/bmp", "image/gif": "image/gif"}
TEXT_EXT = ("txt", "md", "markdown")
SUPPORTED_LABEL = "PDF、Word（.docx）、PowerPoint（.pptx）、Excel（.xlsx）、TXT、Markdown 和 PNG / JPEG / WebP / BMP / GIF 图片"

# Results of a run that repeat if retried unchanged (shown as failed, not offered by 更新索引).
PERMANENT = {"corrupt", "encrypted", "too_large", "image_too_large", "missing"}
MESSAGES = {
    "unsupported_type": f"不支持提取此格式的内容（支持 {SUPPORTED_LABEL}）。文件已完整存储，可正常下载。 / Text cannot be extracted from this format (supported: {SUPPORTED_LABEL}). The file is stored intact and can be downloaded.",
    "too_large": "文件超过内容索引的大小上限，未提取内容。文件已完整存储，可正常下载。 / The file is larger than the content index limit, so no text was extracted. It is stored intact and can be downloaded.",
    "image_too_large": "图片像素过多，未做文字识别。文件已完整存储。 / The image has too many pixels for OCR. The file is stored intact.",
    "encrypted": "PDF 有密码保护，无法提取内容。 / The PDF is password-protected, so its text cannot be extracted.",
    "corrupt": "文件已损坏或格式不正确，无法读取内容。 / The file is damaged or not in the expected format, so its content cannot be read.",
    "missing": "原始文件在存储中缺失，无法提取内容。 / The original file is missing from storage, so nothing could be extracted.",
    "timeout": "处理超时，已停止。可以重试；文件很大时可能仍会超时。 / Processing took too long and was stopped. You can retry; very large files may time out again.",
    "memory": "处理所需内存超出上限，已停止。 / Processing needed more memory than allowed and was stopped.",
    "crashed": "处理程序异常退出（可能超出内存限制或文件格式异常）。可以重试。 / The extractor exited unexpectedly (perhaps a memory limit or an unusual file). You can retry.",
    "interrupted": "处理多次中断，已停止重试。可以稍后手动重试。 / Processing was interrupted several times and retries stopped. You can retry later.",
    "page_limit": "页数超过上限，只索引了前面的页。 / Too many pages; only the first pages were indexed.",
    "ocr_page_limit": "扫描页较多，只对前面的扫描页做了文字识别。 / Many scanned pages; OCR covered only the first ones.",
    "char_limit": "文字过多，只索引了前面的部分。 / Too much text; only the first part was indexed.",
    "output_limit": "提取结果过大，已停止。 / The extracted text was too large, so extraction stopped.",
}


# ----------------------------------------------------------------- classification


def classify(a: Attachment, s: Settings) -> tuple[str | None, str | None]:
    """(kind for app/extraction.py, None) or (None, reason code). From the server-detected type."""
    mime = (a.detected_mime or "").lower()
    name = a.original_name.lower()
    ext = name.rsplit(".", 1)[-1] if "." in name else ""
    if mime == "application/pdf":
        kind, limit = "pdf", s.index_max_file_bytes
    elif mime == DOCX_MIME or (mime == "application/zip" and ext == "docx"):
        kind, limit = "docx", s.index_max_file_bytes
    elif mime == PPTX_MIME or (mime == "application/zip" and ext == "pptx"):
        kind, limit = "pptx", s.index_max_file_bytes
    elif mime == XLSX_MIME or (mime == "application/zip" and ext == "xlsx"):
        kind, limit = "xlsx", s.index_max_file_bytes
    elif mime in IMAGE_KINDS:
        kind, limit = IMAGE_KINDS[mime], s.index_max_image_bytes
    elif ext in TEXT_EXT and (not mime or mime.startswith("text/")):
        kind, limit = "text", s.index_max_text_bytes
    else:
        return None, "unsupported_type"
    if a.size_bytes > limit:
        return None, "too_large"
    return kind, None


def needs_work(row: AttachmentContent | None) -> bool:
    """Would 建立内容索引 / 更新索引 (re)process this supported file?"""
    if row is None:
        return True
    if row.status in ACTIVE:
        return False
    if row.status == "cancelled" or (row.status == "failed" and row.error_code not in PERMANENT):
        return True
    return row.extractor_version < EXTRACTOR_VERSION  # finished (or failed for good) with an older extractor


def file_state(a: Attachment, row: AttachmentContent | None, s: Settings) -> dict[str, Any]:
    """What the file drawer (and MCP get_attachment) shows. `searchable`: extracted text of this
    exact file version is in the index."""
    kind, reason = classify(a, s)
    searchable = bool(row and row.chunks_sha256 == a.sha256 and row.chars > 0)
    d: dict[str, Any] = {"searchable": searchable, "method": row.method if row else None,
                         "pages_total": row.pages_total if row else None,
                         "pages_done": row.pages_done if row else None,
                         "chars": row.chars if row else 0, "error_code": None, "message": None,
                         "indexed_at": iso(row.finished_at) if row and row.chunks_sha256 else None,
                         "needs_index": False, "retryable": False}
    if kind is None:
        d.update(state="unsupported", error_code=reason, message=MESSAGES[reason])
        return d
    if row is None:
        d.update(state="not_indexed", needs_index=True)
        return d
    st = row.status
    if st in ("done", "partial") and row.extractor_version < EXTRACTOR_VERSION:
        st = "outdated"
    elif st == "done" and row.chars == 0:
        st = "no_text"
    d["state"] = st
    if row.error_code:
        d.update(error_code=row.error_code, message=MESSAGES.get(row.error_code, row.error_code))
    d["needs_index"] = needs_work(row)
    d["retryable"] = st not in ACTIVE
    return d


# ----------------------------------------------------------------- web actions


def _files(db: Session, conversation_id: str, ids: list[str] | None = None, *, lock: bool = False):
    q = select(Attachment).where(Attachment.conversation_id == conversation_id, Attachment.status == "bound")
    if ids is not None:
        q = q.where(Attachment.id.in_(ids))
    if lock:
        q = q.with_for_update(read=True)  # conflicts with deletion's FOR UPDATE
    atts = list(db.scalars(q.order_by(Attachment.created_at, Attachment.id)))
    rq = select(AttachmentContent).where(AttachmentContent.attachment_id.in_([a.id for a in atts]))
    rows = {r.attachment_id: r for r in db.scalars(rq.with_for_update() if lock else rq)}
    return atts, rows


def states_for(db: Session, s: Settings, atts: list[Attachment]) -> dict[str, dict[str, Any]]:
    rows = {r.attachment_id: r for r in db.scalars(
        select(AttachmentContent).where(AttachmentContent.attachment_id.in_([a.id for a in atts])))}
    return {a.id: file_state(a, rows.get(a.id), s) for a in atts}


def indexer_alive(db: Session) -> bool:
    cutoff = clock.now() - timedelta(seconds=120)
    return db.scalar(select(WorkerHeartbeat.worker_id).where(
        WorkerHeartbeat.last_seen_at > cutoff,
        WorkerHeartbeat.info["role"].astext.in_(("indexer", "all"))).limit(1)) is not None


def summary(db: Session, s: Settings, conversation_id: str) -> dict[str, Any]:
    conv = get_conversation(db, conversation_id)
    atts, rows = _files(db, conversation_id)
    states = Counter()
    needs = searchable = 0
    current = None
    for a in atts:
        f = file_state(a, rows.get(a.id), s)
        states[f["state"]] += 1
        needs += f["needs_index"]
        searchable += f["searchable"]
        if f["state"] == "processing" and current is None:
            current = {"attachment_id": a.id, "filename": a.original_name,
                       "pages_done": f["pages_done"], "pages_total": f["pages_total"]}
    supported = len(atts) - states["unsupported"]
    running = states["queued"] + states["processing"]
    return {
        "conversation_id": conversation_id,
        "auto_index": conv.auto_index,
        "files": len(atts),
        "supported": supported,
        "searchable": searchable,
        "needs_index": needs,
        "states": dict(states),
        "running": running,
        "current": current,
        # 建立内容索引 until the user indexed anything here, then 更新索引
        "action": None if needs == 0 else ("update" if rows else "build"),
        "indexer_alive": indexer_alive(db),
        "supported_formats": SUPPORTED_LABEL,
    }


def request_index(db: Session, s: Settings, conversation_id: str, attachment_ids: list[str] | None = None) -> dict[str, Any]:
    """Queue the files that need work (all of the conversation's, or exactly `attachment_ids`, which
    also re-runs finished files). Files already queued or running are left alone: no duplicate work."""
    get_conversation(db, conversation_id, lock=True)  # one request at a time per conversation
    atts, rows = _files(db, conversation_id, attachment_ids, lock=True)
    if attachment_ids is not None and len(atts) != len(set(attachment_ids)):
        raise NotFound("attachment not found in this conversation")
    now = clock.now()
    queued = 0
    for a in atts:
        kind, _ = classify(a, s)
        row = rows.get(a.id)
        if kind is None or (row is not None and row.status in ACTIVE):
            continue
        if attachment_ids is None and not needs_work(row):
            continue
        if row is None:
            row = AttachmentContent(attachment_id=a.id, conversation_id=conversation_id, chars=0, extractor_version=0)
            db.add(row)
        row.status, row.run_id, row.attempts, row.error_code = "queued", new_id("run"), 0, None
        row.requested_at, row.started_at, row.finished_at, row.pages_done = now, None, None, None
        db.flush()
        enqueue(db, JOB_KIND, {"attachment_id": a.id, "run_id": row.run_id}, max_attempts=MAX_ATTEMPTS)
        queued += 1
    db.flush()
    return {"queued": queued, **summary(db, s, conversation_id)}


def auto_queue_bound(db: Session, s: Settings, conversation_id: str, atts: list[Attachment]) -> int:
    """Queue newly sent supported attachments when `conversation.auto_index` is enabled.
    Caller (`conversations.post_message`) already holds the conversation row lock."""
    if not atts:
        return 0
    existing = {
        r.attachment_id: r
        for r in db.scalars(select(AttachmentContent).where(AttachmentContent.attachment_id.in_([a.id for a in atts])))
    }
    now = clock.now()
    queued = 0
    for a in atts:
        if a.status != "bound":
            continue
        kind, _ = classify(a, s)
        row = existing.get(a.id)
        if kind is None or (row is not None and row.status in ACTIVE) or not needs_work(row):
            continue
        if row is None:
            row = AttachmentContent(attachment_id=a.id, conversation_id=conversation_id, chars=0, extractor_version=0)
            db.add(row)
        row.status, row.run_id, row.attempts, row.error_code = "queued", new_id("run"), 0, None
        row.requested_at, row.started_at, row.finished_at, row.pages_done = now, None, None, None
        db.flush()
        enqueue(db, JOB_KIND, {"attachment_id": a.id, "run_id": row.run_id}, max_attempts=MAX_ATTEMPTS)
        queued += 1
    if queued:
        db.flush()
    return queued


def cancel(db: Session, s: Settings, conversation_id: str) -> dict[str, Any]:
    """Stop queued and running work of the conversation; earlier results stay searchable."""
    get_conversation(db, conversation_id, lock=True)
    n = db.execute(update(AttachmentContent)
                   .where(AttachmentContent.conversation_id == conversation_id, AttachmentContent.status.in_(ACTIVE))
                   .values(status="cancelled", finished_at=clock.now())).rowcount
    db.flush()
    return {"cancelled": n, **summary(db, s, conversation_id)}


# ----------------------------------------------------------------- extraction (indexer worker)

CJK = r"[⺀-⿿　-ヿ㐀-䶿一-鿿豈-﫿＀-￯]"
_CJK_GAP = re.compile(rf"(?<={CJK})\s+(?={CJK})")
_WS = re.compile(r"\s+")


def flatten(t: str) -> str:
    """One line per chunk: line breaks and the spaces OCR/PDF layout put between Chinese characters
    are removed (so 合同条款 is found across a line break), other whitespace becomes one space."""
    return _WS.sub(" ", _CJK_GAP.sub("", t)).strip()


@dataclass
class Outcome:
    reading: dict[str, Any] | None = None
    segments: list[tuple[int | None, str, str]] = field(default_factory=list)  # (page, method, text)
    pages_total: int | None = None
    pages_done: int = 0
    limit: str | None = None
    error: str | None = None
    stopped: bool = False  # cancelled / source deleted: write nothing
    ended: bool = False


BACKEND_DIR = Path(__file__).resolve().parent.parent.parent
EXTRACTOR = BACKEND_DIR / "app" / "extraction.py"


def run_extraction(s: Settings, path: Path, kind: str, keep_going: Callable[[int, int | None], bool],
                   *, reading: dict[str, Any] | None = None) -> Outcome:
    """Run app/extraction.py on one file. `keep_going(pages_done, pages_total)` is called every
    ~2 s; returning False (cancelled, deleted) kills the process."""
    limits = {"max_text_bytes": s.index_max_text_bytes, "max_docx_xml_bytes": s.index_max_docx_xml_bytes,
              "max_image_pixels": s.index_max_image_pixels, "max_render_pixels": s.index_max_image_pixels // 2,
              "max_pdf_pages": s.index_max_pdf_pages, "max_ocr_pages": s.index_max_ocr_pages,
              "max_chars": s.index_max_chars, "ocr_threads": s.index_ocr_threads}
    if reading is not None:
        limits["reading"] = reading
    threads = str(max(1, s.index_ocr_threads))
    env = {"PATH": os.environ.get("PATH", "/usr/bin:/bin"), "HOME": "/tmp", "LANG": "C.UTF-8",
           "PYTHONDONTWRITEBYTECODE": "1", "PYTHONIOENCODING": "utf-8",
           "OMP_NUM_THREADS": threads, "OPENBLAS_NUM_THREADS": threads,
           # onnxruntime >= 1.31 otherwise records usage telemetry for upload to Microsoft
           "ORT_DISABLE_TELEMETRY": "1"}
    cpu = s.index_file_timeout_seconds * max(1, s.index_ocr_threads) + 30
    budget = ChildLimits(s.index_child_memory_bytes, cpu, cpu + 5, open_files=256, nice=10)
    out = Outcome()
    try:
        with limited_child(EXTRACTOR, [], budget, cwd=BACKEND_DIR, env=env) as proc:
            _read_extraction(proc, {"path": str(path), "kind": kind, "limits": limits}, s, keep_going, out)
    except ChildMemoryExceeded:
        out.error = "memory"
    return out


def _read_extraction(proc: subprocess.Popen, job: dict, s: Settings,
                     keep_going: Callable[[int, int | None], bool], out: Outcome) -> None:
    events: queue.Queue = queue.Queue()
    max_bytes = s.index_max_chars * 4 + (1 << 20)
    err_tail: list[bytes] = []

    def read_out() -> None:
        total = 0
        for line in proc.stdout:  # type: ignore[union-attr]
            total += len(line)
            if total > max_bytes:
                events.put({"event": "error", "code": "output_limit"})
                break
            try:
                events.put(json.loads(line))
            except ValueError:
                pass
        events.put(None)

    def read_err() -> None:
        for line in proc.stderr:  # type: ignore[union-attr]
            err_tail.append(line[-500:])
            del err_tail[:-8]

    threading.Thread(target=read_out, daemon=True).start()
    threading.Thread(target=read_err, daemon=True).start()
    proc.stdin.write(json.dumps(job).encode())  # type: ignore[union-attr]
    proc.stdin.close()  # type: ignore[union-attr]

    deadline = time.monotonic() + s.index_file_timeout_seconds
    next_check = time.monotonic() + 2

    while True:
        try:
            ev = events.get(timeout=0.5)
        except queue.Empty:
            ev = False
        if ev is None:
            break
        if ev:
            kind_ = ev.get("event")
            if kind_ == "reading" and "reading" in job["limits"]:
                out.reading = ev["data"]
            elif kind_ == "segment":
                out.segments.append((ev.get("page"), ev.get("method", "text"), ev.get("text", "")))
            elif kind_ == "start":
                out.pages_total = ev.get("pages")
            elif kind_ == "progress":
                out.pages_done = int(ev.get("done") or 0)
            elif kind_ == "end":
                out.ended, out.limit = True, ev.get("limit")
            elif kind_ == "error":
                out.error = ev.get("code") or "crashed"
                if out.error == "output_limit":
                    kill_group(proc)
        now = time.monotonic()
        if now >= next_check:
            next_check = now + 2
            if not keep_going(out.pages_done, out.pages_total):
                out.stopped = True
                kill_group(proc)
                break
        if now > deadline:
            out.error = "timeout"
            kill_group(proc)
            break
    try:
        rc = proc.wait(timeout=10)
    except subprocess.TimeoutExpired:
        kill_group(proc)
        rc = proc.wait()
    if not out.stopped and out.error is None and not out.ended:
        out.error = "timeout" if rc in (-signal.SIGXCPU, -signal.SIGKILL) else "crashed"
        log.warning("extraction process exited with %s: %s", rc, b"".join(err_tail).decode("utf-8", "replace")[-1000:])


def _live_source(db: Session, attachment_id: str, *, share_lock: bool = False) -> Attachment | None:
    q = (select(Attachment).join(Conversation, Conversation.id == Attachment.conversation_id)
         .where(Attachment.id == attachment_id, Attachment.status == "bound", Conversation.deleted_at.is_(None)))
    if share_lock:
        q = q.with_for_update(read=True, of=Attachment)
    return db.scalar(q)


def index_attachment(s: Settings, store: BlobStore, attachment_id: str, run_id: str) -> str:
    """The `index_attachment` job. Returns what happened (for logs and tests)."""
    with session_scope() as db:
        row = db.scalar(select(AttachmentContent).where(AttachmentContent.attachment_id == attachment_id).with_for_update())
        if row is None or row.run_id != run_id or row.status not in ACTIVE:
            return "stale"  # cancelled, superseded by a newer request, or the file is gone
        a = _live_source(db, attachment_id)
        if a is None:
            row.status, row.finished_at = "cancelled", clock.now()
            return "source_gone"
        row.attempts += 1
        if row.attempts > MAX_ATTEMPTS:
            row.status, row.error_code, row.finished_at = "failed", "interrupted", clock.now()
            return "interrupted"
        kind, reason = classify(a, s)
        if kind is None or not store.exists(a.storage_key):
            row.status, row.error_code, row.finished_at = "failed", reason or "missing", clock.now()
            row.extractor_version = EXTRACTOR_VERSION
            return row.error_code
        storage_key = a.storage_key
        row.status, row.started_at, row.pages_done, row.pages_total = "processing", clock.now(), 0, None
        sha = a.sha256

    def keep_going(done: int, total: int | None) -> bool:
        with session_scope() as db:
            n = db.execute(update(AttachmentContent)
                           .where(AttachmentContent.attachment_id == attachment_id, AttachmentContent.run_id == run_id,
                                  AttachmentContent.status == "processing")
                           .values(pages_done=done, pages_total=total)).rowcount
            return bool(n) and _live_source(db, attachment_id) is not None

    try:
        with store.materialize(storage_key) as path:
            out = run_extraction(s, path, kind, keep_going)
    except BlobMissing:
        with session_scope() as db:
            row = db.scalar(select(AttachmentContent).where(AttachmentContent.attachment_id == attachment_id).with_for_update())
            if row is not None and row.run_id == run_id and row.status == "processing":
                row.status, row.error_code, row.finished_at = "failed", "missing", clock.now()
                row.extractor_version = EXTRACTOR_VERSION
        return "missing"
    if out.stopped:
        return "stopped"

    with session_scope() as db:
        live = _live_source(db, attachment_id, share_lock=True)
        row = db.scalar(select(AttachmentContent).where(AttachmentContent.attachment_id == attachment_id).with_for_update())
        if live is None or live.sha256 != sha or row is None or row.run_id != run_id or row.status != "processing":
            return "discarded"  # deleted, cancelled or superseded while it ran: never resurrect
        row.finished_at = clock.now()
        row.pages_total, row.pages_done = out.pages_total, out.pages_done or None
        texts = [(page, method, flatten(t)) for page, method, t in out.segments]
        texts = [x for x in texts if x[2]]
        if out.error and not texts:
            row.status, row.error_code, row.extractor_version = "failed", out.error, EXTRACTOR_VERSION
            return out.error  # earlier results (if any) stay as they were
        db.execute(delete(AttachmentTextChunk).where(AttachmentTextChunk.attachment_id == attachment_id))
        if texts:
            db.execute(insert(AttachmentTextChunk), [
                {"attachment_id": attachment_id, "ordinal": i, "page": page, "method": method, "text": t}
                for i, (page, method, t) in enumerate(texts)])
        methods = {m for _, m, _ in texts}
        row.method = None if not methods else methods.pop() if len(methods) == 1 else "mixed"
        row.chars = sum(len(t) for _, _, t in texts)
        row.chunks_sha256, row.chunks_version, row.extractor_version = sha, EXTRACTOR_VERSION, EXTRACTOR_VERSION
        row.error_code = out.error or out.limit
        row.status = "partial" if row.error_code else "done"
        return row.status


def reconcile(db: Session) -> int:
    """Rows still marked queued/processing whose job no longer exists (e.g. it ran out of attempts)."""
    from ..db import get_current_tenant

    ctx = get_current_tenant()
    if ctx is not None:
        if ctx.is_space:
            return db.execute(text("""
                UPDATE attachment_contents ac SET status = 'failed', error_code = 'interrupted', finished_at = now()
                WHERE ac.status IN ('queued', 'processing') AND ac.requested_at < now() - interval '2 minutes'
                  AND NOT EXISTS (SELECT 1 FROM core.jobs j WHERE j.space_id = :sid AND j.kind = :kind
                                  AND j.status IN ('queued', 'running') AND j.payload->>'run_id' = ac.run_id)"""),
                              {"sid": ctx.space_id, "kind": JOB_KIND}).rowcount
        return db.execute(text("""
            UPDATE attachment_contents ac SET status = 'failed', error_code = 'interrupted', finished_at = now()
            WHERE ac.status IN ('queued', 'processing') AND ac.requested_at < now() - interval '2 minutes'
              AND NOT EXISTS (SELECT 1 FROM core.jobs j WHERE j.space_id IS NULL AND j.user_id = :uid AND j.kind = :kind
                              AND j.status IN ('queued', 'running') AND j.payload->>'run_id' = ac.run_id)"""),
                          {"uid": ctx.user_id, "kind": JOB_KIND}).rowcount
    return db.execute(text("""
        UPDATE attachment_contents ac SET status = 'failed', error_code = 'interrupted', finished_at = now()
        WHERE ac.status IN ('queued', 'processing') AND ac.requested_at < now() - interval '2 minutes'
          AND NOT EXISTS (SELECT 1 FROM core.jobs j WHERE j.kind = :kind AND j.status IN ('queued', 'running')
                          AND j.payload->>'run_id' = ac.run_id)"""), {"kind": JOB_KIND}).rowcount


def check_ids(ids: list[str] | None) -> list[str] | None:
    if ids is None:
        return None
    if not ids or len(ids) > 500:
        raise Invalid("attachment_ids: 1-500 ids")
    return list(dict.fromkeys(ids))
