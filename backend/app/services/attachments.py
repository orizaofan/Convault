"""Attachment ingestion (streamed, hashed, size-limited) and safe previews.

Uploaded bytes are stored exactly as received: never converted, extracted,
decompressed or executed. Previews are best-effort and their failure never
affects storage or download.
"""

from __future__ import annotations

import contextlib
import logging
import mimetypes
import os
import subprocess
import tempfile
import threading
import time
import unicodedata
import uuid
from collections.abc import Iterable
from datetime import timedelta
from pathlib import Path
from typing import Any

import filetype
from sqlalchemy import event, select
from sqlalchemy.orm import Session, SessionTransaction

from .. import clock
from ..child_process import ChildLimits, ChildMemoryExceeded, limited_child
from ..config import Settings
from ..db import get_current_tenant
from ..models import Attachment, User
from ..storage.blobs import AssembledFile, BlobMissing, BlobStore, BlobTooLarge, BlobWriter
from .conversations import is_svg  # noqa: F401  (re-exported for the routes)
from .conversations import (
    INLINE_IMAGE_MIMES,
    Invalid,
    get_conversation,
    total_attachment_bytes,
)

log = logging.getLogger(__name__)


class QuotaExceeded(Exception):
    pass


class TooLarge(Exception):
    pass


def clean_original_name(name: str | None) -> str:
    """Keep the user's filename for display/export, minus path components and control chars."""
    n = unicodedata.normalize("NFC", name or "")
    n = n.replace("\\", "/").split("/")[-1]
    n = "".join(ch for ch in n if unicodedata.category(ch) not in ("Cc", "Cf") or ch == "‍")
    n = n.strip()
    if n in ("", ".", ".."):
        n = "unnamed"
    return n[:1000]


def detect_mime(head: bytes, name: str, reported_mime: str | None = None) -> str | None:
    rep = (reported_mime or "").split(";", 1)[0].strip().lower()
    lower_name = (name or "").lower()
    kind = filetype.guess(head) if head else None
    if kind is not None:
        # Audio-only WebM / MP4 / Ogg containers share magic bytes with their video counterparts.
        if kind.mime in ("video/webm", "video/x-matroska") and (rep.startswith("audio/") or lower_name.endswith(".weba")):
            return "audio/webm"
        if kind.mime in ("video/mp4", "audio/m4a", "audio/x-m4a") and (rep.startswith("audio/") or lower_name.endswith(".m4a")):
            return "audio/mp4"
        if kind.mime in ("video/ogg", "application/ogg") and (rep.startswith("audio/") or lower_name.endswith((".ogg", ".oga", ".opus"))):
            return "audio/ogg"
        if kind.mime in ("audio/x-wav", "audio/wave"):
            return "audio/wav"
        return kind.mime
    if head.startswith(b"\x1a\x45\xdf\xa3") and (rep.startswith("audio/") or lower_name.endswith(".weba")):
        return "audio/webm"
    if head and b"\x00" not in head[:4096]:
        try:
            head[:4096].decode("utf-8")
            guessed, _ = mimetypes.guess_type(name)
            if guessed and guessed.startswith("text/"):
                return guessed
            return "text/plain"
        except UnicodeDecodeError:
            pass
    return None


def looks_binary(head: bytes) -> bool:
    """Bytes that are not text in any encoding the viewer offers: NUL bytes (except UTF-16 with a byte-order
    mark), or many control characters."""
    if not head or head.startswith((b"\xff\xfe", b"\xfe\xff")):
        return False
    if b"\x00" in head:
        return True
    controls = sum(1 for b in head if b < 32 and b not in (9, 10, 12, 13, 27))
    return controls > len(head) * 0.05


def effective_quota_bytes(db: Session, settings: Settings) -> int:
    ctx = get_current_tenant()
    if ctx is not None:
        if ctx.space_id is not None:
            from ..models import Space

            sp = db.get(Space, ctx.space_id)
            if sp is not None and sp.storage_quota_bytes is not None:
                return int(sp.storage_quota_bytes)
        elif ctx.user_id is not None:
            u = db.get(User, ctx.user_id)
            if u is not None and u.storage_quota_bytes is not None:
                return int(u.storage_quota_bytes)
    return int(settings.storage_quota_bytes)


def check_quota(db: Session, settings: Settings, incoming: int) -> None:
    quota = effective_quota_bytes(db, settings)
    if quota > 0:
        used = total_attachment_bytes(db)
        if used + incoming > quota:
            raise QuotaExceeded(f"storage quota exceeded ({used} + {incoming} > {quota} bytes)")


@event.listens_for(Session, "after_commit")
def _keep_committed_blobs(db: Session) -> None:
    pending = db.info.get("new_attachment_blobs", {})
    tx = db.get_nested_transaction() or db.get_transaction()
    blobs = pending.pop(tx, [])
    if blobs and tx.nested:
        # Releasing a savepoint still leaves the enclosing transaction free to roll back.
        pending.setdefault(tx.parent, []).extend(blobs)


@event.listens_for(Session, "after_transaction_end")
def _discard_rolled_back_blobs(db: Session, tx: SessionTransaction) -> None:
    blobs = db.info.get("new_attachment_blobs", {}).pop(tx, [])
    if not blobs:
        return
    durable = set()
    if not tx.nested:
        # A disconnect during COMMIT can leave its outcome unknown. Keep bytes if the row
        # committed or the database is unavailable to confirm the outcome.
        try:
            with Session(db.get_bind()) as check:
                durable = set(check.scalars(select(Attachment.storage_key).where(
                    Attachment.storage_key.in_([key for _, key in blobs]))))
        except Exception:
            log.exception("could not verify rolled-back attachment blobs for cleanup")
            return
    for store, key in blobs:
        if key not in durable:
            try:
                store.delete(key)
            except OSError:
                log.exception("could not remove rolled-back attachment blob %s", key)


def finalize_upload(
    db: Session,
    settings: Settings,
    store: BlobStore,
    writer: BlobWriter | AssembledFile,
    *,
    conversation_id: str,
    original_name: str,
    reported_mime: str | None,
    source_kind: str = "web",
    provenance: dict[str, Any] | None = None,
) -> Attachment:
    """Commit a fully-written upload and create its (staged) attachment row."""
    try:
        get_conversation(db, conversation_id)
        check_quota(db, settings, writer.size)
        name = clean_original_name(original_name)
        detected = detect_mime(writer.head, name, reported_mime)
        key = writer.commit()
        tx = db.get_nested_transaction() or db.get_transaction()
        db.info.setdefault("new_attachment_blobs", {}).setdefault(tx, []).append((store, key))
    except BaseException:
        if isinstance(writer, BlobWriter):
            writer.abort()
        raise
    att = Attachment(
        conversation_id=conversation_id,
        storage_key=key,
        original_name=name,
        reported_mime=(reported_mime or None) and reported_mime[:255],
        detected_mime=detected,
        size_bytes=writer.size,
        sha256=writer.sha256,
        source_kind=source_kind,
        provenance=provenance,
        status="staged",
    )
    if detected in INLINE_IMAGE_MIMES:
        _probe_image(settings, store, att)
    else:
        att.preview_status = "unsupported"
    db.add(att)
    db.flush()
    return att


def store_chunks(
    db: Session,
    settings: Settings,
    store: BlobStore,
    chunks: Iterable[bytes],
    **kwargs: Any,
) -> Attachment:
    """Synchronous ingestion path (used by IM adapters / CLI)."""
    writer = store.writer(settings.max_upload_bytes)
    try:
        for chunk in chunks:
            writer.write(chunk)
    except BlobTooLarge as e:
        writer.abort()
        raise TooLarge(f"file exceeds the {settings.max_upload_bytes} byte upload limit") from e
    except BaseException:
        writer.abort()
        raise
    return finalize_upload(db, settings, store, writer, **kwargs)


# ------------------------------------------------------------------ previews


# Only these decoders ever see uploaded bytes (Pillow would otherwise try every plugin).
PIL_FORMATS = {"image/png": "PNG", "image/jpeg": "JPEG", "image/gif": "GIF", "image/webp": "WEBP", "image/bmp": "BMP"}
_render_slots: threading.BoundedSemaphore | None = None


def _configure_pillow(settings: Settings):
    from PIL import Image

    # Larger images raise DecompressionBombError instead of being decoded.
    Image.MAX_IMAGE_PIXELS = settings.thumbnail_max_pixels
    return Image


@contextlib.contextmanager
def _open_image(settings: Settings, store: BlobStore, att: Attachment):
    Image = _configure_pillow(settings)
    fmt = PIL_FORMATS.get(att.detected_mime or "")
    if fmt is None:
        raise ValueError("format not allowed for decoding")
    with store.materialize(att.storage_key) as src:
        with Image.open(src, formats=[fmt]) as im:
            if im.width * im.height > settings.thumbnail_max_pixels:
                raise ValueError("image too large to preview")
            yield im


def _probe_image(settings: Settings, store: BlobStore, att: Attachment) -> None:
    if att.size_bytes > settings.thumbnail_max_source_bytes:
        att.preview_status = "unsupported"
        return
    try:
        with _open_image(settings, store, att) as im:
            att.image_width, att.image_height = im.size
        att.preview_status = "ready"
    except Exception as e:  # noqa: BLE001 — any decoder failure just disables preview
        log.info("image probe failed for %s: %s", att.id, type(e).__name__)
        att.preview_status = "failed"


def _tenant_derived_dir(settings: Settings) -> Path:
    ctx = get_current_tenant()
    return (settings.derived_dir / ctx.schema) if ctx is not None else settings.derived_dir


def thumbnail_path(settings: Settings, attachment_id: str) -> Path:
    return _tenant_derived_dir(settings) / "thumbs" / f"{attachment_id}.webp"


def view_path(settings: Settings, attachment_id: str) -> Path:
    """Large derived preview (SVG only; raster images are shown from the original)."""
    return _tenant_derived_dir(settings) / "views" / f"{attachment_id}.webp"


SVG_VIEW_SIDE = 1600
SVG_RENDERER = Path(__file__).resolve().parent.parent / "svg_render.py"
PDF_RENDERER = Path(__file__).resolve().parent.parent / "pdf_render.py"
PDF_MAX_RENDER_PIXELS = 12_000_000


class PreviewFailed(Exception):
    def __init__(self, message: str, *, code: str = "failed"):
        super().__init__(message)
        self.code = code


SVG_LIMITS = ChildLimits(memory=768 * 1024**2, cpu_soft=10, cpu_hard=12, open_files=64)
PDF_LIMITS = ChildLimits(memory=1024**3, cpu_soft=12, cpu_hard=15, open_files=64)


def _run_preview(script: Path, args: list[str], limits: ChildLimits, *, timeout: int,
                 data: bytes | None = None) -> subprocess.CompletedProcess:
    with tempfile.TemporaryDirectory(prefix="preview-") as empty:
        try:
            with limited_child(script, args, limits, cwd=empty, env={"PATH": "/usr/bin:/bin", "LANG": "C.UTF-8"}) as proc:
                stdout, stderr = proc.communicate(input=data, timeout=timeout)
        except ChildMemoryExceeded as exc:
            raise PreviewFailed(str(exc), code="memory") from None
        return subprocess.CompletedProcess(proc.args, proc.returncode, stdout, stderr)


def _render_svg(settings: Settings, store: BlobStore, att: Attachment, view_tmp: Path, thumb_tmp: Path):
    """Rasterize in app/svg_render.py (sanitized, isolated), then re-encode both derived images here."""
    import io

    Image = _configure_pillow(settings)
    if att.size_bytes > settings.thumbnail_max_source_bytes:
        raise PreviewFailed("file too large to preview")
    try:
        with store.open(att.storage_key) as f:
            data = f.read(settings.thumbnail_max_source_bytes + 1)
    except BlobMissing:
        raise PreviewFailed("original file is missing from storage", code="missing") from None
    except OSError as e:
        raise PreviewFailed(f"storage unavailable: {e}", code="failed") from None
    if len(data) > settings.thumbnail_max_source_bytes:
        raise PreviewFailed("file too large to preview")
    try:
        proc = _run_preview(SVG_RENDERER, [str(SVG_VIEW_SIDE)], SVG_LIMITS, data=data, timeout=20)
    except subprocess.TimeoutExpired:
        raise PreviewFailed("rendering took too long") from None
    if proc.returncode != 0:
        raise PreviewFailed(proc.stderr.decode("utf-8", "replace")[:300] or f"renderer exited with {proc.returncode}")
    with Image.open(io.BytesIO(proc.stdout), formats=["PNG"]) as im:
        im.load()
        size = im.size
        rgba = im.convert("RGBA")
        rgba.save(view_tmp, "WEBP", quality=90)
        rgba.thumbnail((640, 640))
        rgba.save(thumb_tmp, "WEBP", quality=80)
    return size


def ensure_svg_preview(settings: Settings, store: BlobStore, att: Attachment) -> tuple[Path, Path, tuple[int, int] | None]:
    """(thumbnail, view, rendered size or None if cached). Raises PreviewFailed with a reason."""
    thumb, view = thumbnail_path(settings, att.id), view_path(settings, att.id)
    if thumb.is_file() and view.is_file():
        return thumb, view, None
    global _render_slots
    if _render_slots is None:
        _render_slots = threading.BoundedSemaphore(max(1, settings.thumbnail_max_concurrency))
    if not _render_slots.acquire(timeout=20):
        raise PreviewFailed("preview renderer busy, try again")
    suffix = f".{os.getpid()}.{uuid.uuid4().hex[:8]}.tmp"
    view_tmp, thumb_tmp = view.with_suffix(suffix), thumb.with_suffix(suffix)
    try:
        view.parent.mkdir(parents=True, exist_ok=True)
        thumb.parent.mkdir(parents=True, exist_ok=True)
        size = _render_svg(settings, store, att, view_tmp, thumb_tmp)
        if not (_publish_thumbnail(att.id, view_tmp, view) and _publish_thumbnail(att.id, thumb_tmp, thumb)):
            raise PreviewFailed("file was deleted")
        return thumb, view, size
    finally:
        _render_slots.release()
        view_tmp.unlink(missing_ok=True)
        thumb_tmp.unlink(missing_ok=True)


def _render_thumbnail(settings: Settings, store: BlobStore, att: Attachment, tmp: Path) -> None:
    global _render_slots
    if _render_slots is None:
        _render_slots = threading.BoundedSemaphore(max(1, settings.thumbnail_max_concurrency))
    # Bound decoder memory: at most N full-size decodes at once per process.
    if not _render_slots.acquire(timeout=20):
        raise TimeoutError("thumbnail renderer busy")
    try:
        _render(settings, store, att, tmp)
    finally:
        _render_slots.release()


def _render(settings: Settings, store: BlobStore, att: Attachment, tmp: Path) -> None:
    with _open_image(settings, store, att) as im:
        if im.format == "JPEG":
            im.draft("RGB", (1280, 1280))  # decode at reduced scale
        im.seek(0)
        im.thumbnail((640, 640))
        if im.mode not in ("RGB", "RGBA"):
            im = im.convert("RGBA")
        im.save(tmp, "WEBP", quality=80)


def _publish_thumbnail(attachment_id: str, tmp: Path, out: Path) -> bool:
    """Move a rendered thumbnail into place only if the attachment is still live.

    FOR SHARE on the attachment row conflicts with the FOR UPDATE that deletion and the
    purge take, so a deletion either happens entirely before (we discard the file) or
    after (the purge removes the published file). A crash leaves at most a *.tmp file or
    a thumbnail without a live row; the purge's orphan sweep removes both.
    """
    from ..db import session_scope

    with session_scope() as db:
        live = db.scalar(
            select(Attachment.id)
            .where(Attachment.id == attachment_id, Attachment.status != "deleted")
            .with_for_update(read=True)
        )
        if live is None:
            tmp.unlink(missing_ok=True)
            return False
        os.replace(tmp, out)
        return True


def ensure_thumbnail(settings: Settings, store: BlobStore, att: Attachment) -> Path | None:
    """Re-encoded WebP thumbnail (never the original bytes), cached on disk."""
    if att.detected_mime not in INLINE_IMAGE_MIMES or att.preview_status in ("failed", "unsupported"):
        return None
    out = thumbnail_path(settings, att.id)
    if out.is_file():
        return out
    tmp = out.with_suffix(f".{os.getpid()}.{uuid.uuid4().hex[:8]}.tmp")
    try:
        out.parent.mkdir(parents=True, exist_ok=True)
        _render_thumbnail(settings, store, att, tmp)
        return out if _publish_thumbnail(att.id, tmp, out) else None
    except Exception as e:  # noqa: BLE001
        tmp.unlink(missing_ok=True)
        log.info("thumbnail failed for %s: %s", att.id, type(e).__name__)
        return None


def sweep_orphan_thumbnails(db: Session, settings: Settings, tmp_max_age_seconds: float = 600) -> int:
    """Remove thumbnails, SVG views and PDF page previews without a live attachment row, and stale partial renders."""
    root = _tenant_derived_dir(settings)
    return (
        sum(_sweep(db, root / sub, tmp_max_age_seconds) for sub in ("thumbs", "views"))
        + _sweep_pdf(db, root / "pdf", tmp_max_age_seconds)
    )


def pdf_info_path(settings: Settings, attachment_id: str) -> Path:
    return _tenant_derived_dir(settings) / "pdf" / f"{attachment_id}.json"


def pdf_page_path(settings: Settings, attachment_id: str, page: int, dpi: int) -> Path:
    return _tenant_derived_dir(settings) / "pdf" / f"{attachment_id}_p{page}_{dpi}.webp"


def remove_pdf_previews(settings: Settings, attachment_id: str) -> None:
    pdf_dir = _tenant_derived_dir(settings) / "pdf"
    if not pdf_dir.is_dir():
        return
    pdf_info_path(settings, attachment_id).unlink(missing_ok=True)
    for f in pdf_dir.glob(f"{attachment_id}_p*.webp"):
        f.unlink(missing_ok=True)


def ensure_pdf_info(settings: Settings, store: BlobStore, att: Attachment) -> dict[str, Any]:
    """Return {"page_count": int} for a PDF attachment, cached on disk."""
    import json

    if att.detected_mime != "application/pdf":
        raise PreviewFailed("not a PDF document", code="not_pdf")
    out = pdf_info_path(settings, att.id)
    if out.is_file():
        try:
            return json.loads(out.read_text(encoding="utf-8"))
        except Exception:  # noqa: BLE001
            out.unlink(missing_ok=True)
    global _render_slots
    if _render_slots is None:
        _render_slots = threading.BoundedSemaphore(max(1, settings.thumbnail_max_concurrency))
    if not _render_slots.acquire(timeout=20):
        raise PreviewFailed("preview renderer busy, try again", code="busy")
    tmp = out.with_suffix(f".{os.getpid()}.{uuid.uuid4().hex[:8]}.tmp")
    try:
        try:
            with store.materialize(att.storage_key) as src:
                out.parent.mkdir(parents=True, exist_ok=True)
                try:
                    proc = _run_preview(PDF_RENDERER, ["info", str(src)], PDF_LIMITS, timeout=15)
                except subprocess.TimeoutExpired:
                    raise PreviewFailed("PDF inspection timed out", code="timeout") from None
        except BlobMissing:
            raise PreviewFailed("original file is missing from storage", code="missing") from None
        except OSError as e:
            raise PreviewFailed(f"storage unavailable: {e}", code="busy") from None
        if proc.returncode == 3:
            raise PreviewFailed("encrypted", code="encrypted")
        if proc.returncode != 0:
            raise PreviewFailed(proc.stderr.decode("utf-8", "replace")[:200] or "corrupt", code="corrupt")
        data = json.loads(proc.stdout.decode("utf-8"))
        tmp.write_text(json.dumps(data), encoding="utf-8")
        if not _publish_thumbnail(att.id, tmp, out):
            raise PreviewFailed("file was deleted", code="deleted")
        return data
    finally:
        _render_slots.release()
        tmp.unlink(missing_ok=True)


def ensure_pdf_page(settings: Settings, store: BlobStore, att: Attachment, page: int, dpi: int = 150) -> Path:
    """Render 1-based `page` of a PDF attachment to WebP, cached on disk."""
    if att.detected_mime != "application/pdf":
        raise PreviewFailed("not a PDF document", code="not_pdf")
    dpi = 220 if dpi >= 200 else 150
    out = pdf_page_path(settings, att.id, page, dpi)
    if out.is_file():
        return out
    global _render_slots
    if _render_slots is None:
        _render_slots = threading.BoundedSemaphore(max(1, settings.thumbnail_max_concurrency))
    if not _render_slots.acquire(timeout=20):
        raise PreviewFailed("preview renderer busy, try again", code="busy")
    tmp = out.with_suffix(f".{os.getpid()}.{uuid.uuid4().hex[:8]}.tmp")
    try:
        try:
            with store.materialize(att.storage_key) as src:
                out.parent.mkdir(parents=True, exist_ok=True)
                try:
                    proc = _run_preview(
                        PDF_RENDERER, ["page", str(src), str(page), str(dpi), str(PDF_MAX_RENDER_PIXELS)],
                        PDF_LIMITS, timeout=25,
                    )
                except subprocess.TimeoutExpired:
                    raise PreviewFailed("PDF page rendering timed out", code="timeout") from None
        except BlobMissing:
            raise PreviewFailed("original file is missing from storage", code="missing") from None
        except OSError as e:
            raise PreviewFailed(f"storage unavailable: {e}", code="busy") from None
        if proc.returncode == 3:
            raise PreviewFailed("encrypted", code="encrypted")
        if proc.returncode == 4:
            raise PreviewFailed("page out of range", code="range")
        if proc.returncode != 0 or not proc.stdout:
            raise PreviewFailed(proc.stderr.decode("utf-8", "replace")[:200] or "corrupt", code="corrupt")
        tmp.write_bytes(proc.stdout)
        if not _publish_thumbnail(att.id, tmp, out):
            raise PreviewFailed("file was deleted", code="deleted")
        return out
    finally:
        _render_slots.release()
        tmp.unlink(missing_ok=True)


def _sweep_pdf(db: Session, d: Path, tmp_max_age_seconds: float) -> int:
    if not d.is_dir():
        return 0
    removed = 0
    cutoff = time.time() - tmp_max_age_seconds
    for t in d.glob("*.tmp"):
        try:
            if t.stat().st_mtime < cutoff:
                t.unlink()
                removed += 1
        except FileNotFoundError:
            pass
    files = [*d.glob("*.webp"), *d.glob("*.json")]
    for i in range(0, len(files), 1000):
        chunk = files[i : i + 1000]
        att_ids = {f.stem.split("_p", 1)[0] for f in chunk}
        live = set(db.scalars(select(Attachment.id).where(Attachment.id.in_(att_ids), Attachment.status != "deleted")))
        for f in chunk:
            if f.stem.split("_p", 1)[0] not in live:
                f.unlink(missing_ok=True)
                removed += 1
    return removed


def _sweep(db: Session, d: Path, tmp_max_age_seconds: float) -> int:
    if not d.is_dir():
        return 0
    removed = 0
    cutoff = time.time() - tmp_max_age_seconds
    for t in d.glob("*.tmp"):
        try:
            if t.stat().st_mtime < cutoff:
                t.unlink()
                removed += 1
        except FileNotFoundError:
            pass
    files = list(d.glob("*.webp"))
    for i in range(0, len(files), 1000):
        chunk = files[i : i + 1000]
        live = set(db.scalars(
            select(Attachment.id).where(Attachment.id.in_([f.stem for f in chunk]), Attachment.status != "deleted")
        ))
        for f in chunk:
            if f.stem not in live:
                f.unlink(missing_ok=True)
                removed += 1
    return removed


# ------------------------------------------------------------------ cleanup


def sweep_abandoned_staged(db: Session, settings: Settings, store: BlobStore) -> int:
    """Delete uploads that were never attached to a sent message."""
    cutoff = clock.now() - timedelta(hours=settings.staged_upload_abandon_hours)
    rows = list(
        db.scalars(
            select(Attachment)
            .where(Attachment.status == "staged", Attachment.message_id.is_(None), Attachment.created_at < cutoff)
            .with_for_update(skip_locked=True)
            .limit(500)
        )
    )
    for a in rows:
        store.delete(a.storage_key)
        try:
            thumbnail_path(settings, a.id).unlink()
        except FileNotFoundError:
            pass
        db.delete(a)
    db.flush()
    return len(rows)


def delete_staged_attachment(db: Session, settings: Settings, store: BlobStore, attachment_id: str) -> None:
    a = db.scalar(select(Attachment).where(Attachment.id == attachment_id).with_for_update())
    if a is None:
        return
    if a.status != "staged":
        raise Invalid("only unsent uploads can be removed")
    store.delete(a.storage_key)
    db.delete(a)
