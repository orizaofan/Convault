"""Shared HTTP helpers: safe file responses and access to app services."""

from __future__ import annotations

import stat
from collections.abc import Iterator
from pathlib import Path
from urllib.parse import quote

from fastapi import HTTPException, Request, Response
from fastapi.responses import FileResponse, StreamingResponse

from .. import request_trace
from ..config import Settings
from ..messaging.base import MessagingAdapter
from ..models import Attachment
from ..services.conversations import is_inline_audio, is_inline_image, is_inline_video
from ..staging.registry import StagingRegistry
from ..storage.blobs import BlobMissing, BlobStore

# Applied to every response that carries user-supplied bytes: nothing can run
# in the application origin even if a browser decides to render it.
CONTENT_SECURITY_HEADERS = {
    "X-Content-Type-Options": "nosniff",
    "Content-Security-Policy": "default-src 'none'; sandbox",
    "Referrer-Policy": "no-referrer",
    "Cross-Origin-Resource-Policy": "same-origin",
}


def settings_of(request: Request) -> Settings:
    return request.app.state.settings


def store_of(request: Request) -> BlobStore:
    return request.app.state.store


def staging_of(request: Request) -> StagingRegistry:
    return request.app.state.staging


def adapters_of(request: Request) -> dict[str, MessagingAdapter]:
    return request.app.state.adapters


def content_disposition(kind: str, filename: str) -> str:
    ascii_fallback = "".join(c if 32 <= ord(c) < 127 and c not in '"\\;' else "_" for c in filename) or "download"
    return f"{kind}; filename=\"{ascii_fallback}\"; filename*=UTF-8''{quote(filename, safe='')}"


def _parse_byte_range(range_header: str, total_size: int) -> tuple[int, int] | str | None:
    raw = (range_header or "").strip()
    if not raw.lower().startswith("bytes="):
        return None
    spec = raw[6:].strip()
    if not spec or "," in spec:
        return None
    if "-" not in spec:
        return "unsatisfiable"
    left, right = spec.split("-", 1)
    left, right = left.strip(), right.strip()
    if total_size <= 0:
        return "unsatisfiable"
    if not left:
        if not right.isdigit():
            return "unsatisfiable"
        suffix = int(right)
        if suffix <= 0:
            return "unsatisfiable"
        return max(0, total_size - suffix), total_size - 1
    if not left.isdigit():
        return "unsatisfiable"
    start = int(left)
    if start >= total_size:
        return "unsatisfiable"
    if not right:
        return start, total_size - 1
    if not right.isdigit():
        return "unsatisfiable"
    end = int(right)
    if end < start:
        return "unsatisfiable"
    return start, min(end, total_size - 1)


def attachment_response(
    store: BlobStore,
    att: Attachment,
    inline: bool = False,
    request: Request | None = None,
) -> Response:
    show_inline = inline and (is_inline_image(att) or is_inline_video(att) or is_inline_audio(att))
    media_type = (att.detected_mime or "application/octet-stream") if show_inline else "application/octet-stream"
    headers = dict(CONTENT_SECURITY_HEADERS)
    headers["Content-Disposition"] = content_disposition("inline" if show_inline else "attachment", att.original_name)
    headers["X-Content-SHA256"] = att.sha256
    headers["Cache-Control"] = "private, max-age=0, must-revalidate"

    request_trace.attachment(att.id)
    path = store.local_path(att.storage_key)
    if path is not None:
        try:
            info = path.stat()
        except (FileNotFoundError, NotADirectoryError) as exc:
            request_trace.fail("local_stat", "path_missing", exc)
            raise HTTPException(status_code=410, detail="original file is missing from storage") from None
        if not stat.S_ISREG(info.st_mode):
            request_trace.fail("local_stat", "not_regular_file")
            raise HTTPException(status_code=410, detail="original file is missing from storage")
        return FileResponse(
            path,
            media_type=media_type,
            headers=headers,
            stat_result=info,
        )

    try:
        total_size = store.size(att.storage_key)
    except BlobMissing as exc:
        request_trace.fail("head_object", "object_missing", exc)
        raise HTTPException(status_code=410, detail="original file is missing from storage") from None
    except OSError as exc:
        request_trace.fail("head_object", "storage_error", exc)
        raise HTTPException(status_code=503, detail="storage temporarily unavailable") from None

    headers["Accept-Ranges"] = "bytes"
    range_hdr = request.headers.get("range") if request is not None else None
    parsed = _parse_byte_range(range_hdr, total_size) if range_hdr else None
    if parsed == "unsatisfiable":
        return Response(
            status_code=416,
            headers={**headers, "Content-Range": f"bytes */{total_size}"},
        )

    is_head = request is not None and request.method.upper() == "HEAD"
    if isinstance(parsed, tuple):
        start, end = parsed
        part_headers = {
            **headers,
            "Content-Range": f"bytes {start}-{end}/{total_size}",
            "Content-Length": str(end - start + 1),
        }
        if is_head:
            return Response(status_code=206, media_type=media_type, headers=part_headers)
        try:
            chunks = store.open_range(att.storage_key, start, end)
        except BlobMissing as exc:
            request_trace.fail("get_range", "object_missing", exc)
            raise HTTPException(status_code=410, detail="original file is missing from storage") from None
        except OSError as exc:
            request_trace.fail("get_range", "storage_error", exc)
            raise HTTPException(status_code=503, detail="storage temporarily unavailable") from None
        return StreamingResponse(chunks, status_code=206, media_type=media_type, headers=part_headers)

    full_headers = {**headers, "Content-Length": str(total_size)}
    if is_head or total_size == 0:
        return Response(content=b"", status_code=200, media_type=media_type, headers=full_headers)
    try:
        stream_f = store.open(att.storage_key)
    except BlobMissing as exc:
        request_trace.fail("get_object", "object_missing", exc)
        raise HTTPException(status_code=410, detail="original file is missing from storage") from None
    except OSError as exc:
        request_trace.fail("get_object", "storage_error", exc)
        raise HTTPException(status_code=503, detail="storage temporarily unavailable") from None

    def _iter_full() -> Iterator[bytes]:
        try:
            while chunk := stream_f.read(524288):
                yield chunk
        finally:
            stream_f.close()

    return StreamingResponse(_iter_full(), status_code=200, media_type=media_type, headers=full_headers)


def file_download(path: Path, filename: str, sha256: str | None = None, media_type: str = "application/zip") -> FileResponse:
    if not path.is_file():
        request_trace.fail("file_download", "file_unavailable")
        raise HTTPException(status_code=410, detail="file is no longer available")
    headers = dict(CONTENT_SECURITY_HEADERS)
    headers["Content-Disposition"] = content_disposition("attachment", filename)
    headers["Cache-Control"] = "private, no-store"
    if sha256:
        headers["X-Content-SHA256"] = sha256
    return FileResponse(path, media_type=media_type, headers=headers)


def stream_download(chunks, filename: str, size: int | None, sha256: str | None) -> StreamingResponse:  # noqa: ANN001
    headers = dict(CONTENT_SECURITY_HEADERS)
    headers["Content-Disposition"] = content_disposition("attachment", filename)
    headers["Cache-Control"] = "private, no-store"
    if size is not None:
        headers["Content-Length"] = str(size)
    if sha256:
        headers["X-Content-SHA256"] = sha256
    return StreamingResponse(chunks, media_type="application/zip", headers=headers)
