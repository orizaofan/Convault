"""Safe, extraction-free preview for .zip attachments.

Reads only the ZIP central directory to list entries, streams plain-text/code members,
magic-byte-verified raster images, or in-memory extracted OOXML (.pptx/.docx/.xlsx)
structured previews without ever writing extracted files to disk.
"""

from __future__ import annotations

import codecs
import io
import zipfile
from collections.abc import Iterator
from pathlib import Path
from typing import Any

from .attachments import looks_binary
from .conversations import Invalid, NotFound
from .office_preview import MAX_OFFICE_FILE_BYTES, OFFICE_EXTS, extract_office_preview

MAX_LIST_ENTRIES = 2000
MAX_MEMBER_UNCOMPRESSED_BYTES = 5 * 1024 * 1024  # 5 MB safety cap for text/code members
MAX_IMAGE_MEMBER_BYTES = 16 * 1024 * 1024  # 16 MB safety cap for raster images
MAX_PDF_MEMBER_BYTES = 30 * 1024 * 1024  # 30 MB safety cap for PDF inside ZIP
MAX_PDF_RENDER_PIXELS = 8_000_000
MAX_TEXT_PREVIEW_BYTES = 256 * 1024  # 256 KB max previewed plain text per member

TEXT_EXTS = {
    "txt", "md", "markdown", "json", "jsonl", "yaml", "yml", "toml", "ini", "cfg", "conf", "env",
    "xml", "html", "htm", "css", "scss", "less", "svg",
    "js", "jsx", "mjs", "cjs", "ts", "tsx", "py", "pyi", "rb", "go", "rs", "java", "kt", "swift",
    "c", "h", "cc", "cpp", "hpp", "cs", "php", "sh", "bash", "zsh", "ps1", "bat", "cmd",
    "sql", "csv", "tsv", "log", "diff", "patch", "dockerfile", "makefile", "gitignore",
}
TEXT_NAMES = {
    "readme", "license", "makefile", "dockerfile", "procfile", "gemfile", "rakefile",
    "cmakelists.txt", ".gitignore", ".env.example", ".editorconfig",
}
IMAGE_EXTS = {"png", "jpg", "jpeg", "webp", "gif", "bmp", "avif"}


def _ext_of(disp_path: str) -> str:
    name = disp_path.rstrip("/").rsplit("/", 1)[-1].lower()
    if "." not in name:
        return ""
    return name.rsplit(".", 1)[-1]


def _is_text_name(disp_path: str) -> bool:
    name = disp_path.rstrip("/").rsplit("/", 1)[-1].lower()
    if not name:
        return False
    if name in TEXT_NAMES:
        return True
    return _ext_of(disp_path) in TEXT_EXTS


def _entry_preview_kind(disp_path: str, file_size: int, is_dir: bool, encrypted: bool) -> str | None:
    if is_dir or encrypted:
        return None
    ext = _ext_of(disp_path)
    if ext in IMAGE_EXTS:
        return "image" if file_size <= MAX_IMAGE_MEMBER_BYTES else None
    if ext == "pdf":
        return "pdf" if file_size <= MAX_PDF_MEMBER_BYTES else None
    if ext in OFFICE_EXTS:
        return "office" if file_size <= MAX_OFFICE_FILE_BYTES else None
    if _is_text_name(disp_path) and file_size <= MAX_MEMBER_UNCOMPRESSED_BYTES:
        return "text"
    return None


def _safe_display_path(raw: str) -> str:
    # Normalize backslashes for display only; never join onto host filesystem.
    return raw.replace("\\", "/")


def _decode_bytes(raw: bytes) -> tuple[str, str]:
    for bom, enc in (
        (codecs.BOM_UTF8, "utf-8-sig"),
        (codecs.BOM_UTF16_LE, "utf-16"),
        (codecs.BOM_UTF16_BE, "utf-16"),
    ):
        if raw.startswith(bom):
            return raw.decode(enc, errors="replace"), enc
    for enc in ("utf-8", "gb18030"):
        try:
            return raw.decode(enc), enc
        except UnicodeDecodeError:
            pass
    return raw.decode("utf-8", errors="replace"), "utf-8"


def _sniff_raster_image(data: bytes) -> str | None:
    if data.startswith(b"\x89PNG\r\n\x1a\n"):
        return "image/png"
    if data.startswith(b"\xff\xd8\xff"):
        return "image/jpeg"
    if data.startswith((b"GIF87a", b"GIF89a")):
        return "image/gif"
    if len(data) >= 12 and data[:4] == b"RIFF" and data[8:12] == b"WEBP":
        return "image/webp"
    if data.startswith(b"BM"):
        return "image/bmp"
    if len(data) >= 12 and data[4:8] == b"ftyp" and data[8:12] in (b"avif", b"avis", b"mif1"):
        return "image/avif"
    return None


def list_zip_entries(blob_path: Path, *, max_entries: int = MAX_LIST_ENTRIES) -> dict[str, Any]:
    """Inspect a ZIP file's central directory without extracting anything to disk."""
    try:
        with zipfile.ZipFile(blob_path, "r") as zf:
            infos = zf.infolist()
            total_entries = len(infos)
            total_uncompressed = sum(i.file_size for i in infos if not i.is_dir())
            entries: list[dict[str, Any]] = []
            for info in infos[:max_entries]:
                is_dir = info.is_dir()
                encrypted = bool(info.flag_bits & 0x1)
                disp = _safe_display_path(info.filename)
                pkind = _entry_preview_kind(disp, info.file_size, is_dir, encrypted)
                entries.append(
                    {
                        "path": info.filename,
                        "display_path": disp,
                        "size_bytes": info.file_size,
                        "compressed_bytes": info.compress_size,
                        "is_dir": is_dir,
                        "encrypted": encrypted,
                        "previewable": pkind is not None,
                        "preview_kind": pkind,
                    }
                )
            return {
                "total_entries": total_entries,
                "truncated": total_entries > max_entries,
                "total_uncompressed_bytes": total_uncompressed,
                "entries": entries,
            }
    except (zipfile.BadZipFile, OSError) as exc:
        raise Invalid("压缩包损坏或无法读取 / invalid or unreadable zip archive") from exc


def _resolve_entry(zf: zipfile.ZipFile, member_path: str) -> zipfile.ZipInfo:
    if not member_path or "\x00" in member_path:
        raise Invalid("invalid archive entry path")
    try:
        info = zf.getinfo(member_path)
    except KeyError as exc:
        raise NotFound("archive entry not found") from exc
    if info.is_dir():
        raise Invalid("cannot preview directory entry")
    if info.flag_bits & 0x1:
        raise Invalid("此压缩包条目已加密，无法在线预览 / encrypted entry cannot be previewed")
    return info


def read_zip_member_text(blob_path: Path, member_path: str) -> dict[str, Any]:
    """Read a plain-text member (<= 256 KB) or extract Office (.pptx/.docx/.xlsx) preview in memory."""
    disp = _safe_display_path(member_path)
    ext = _ext_of(disp)
    try:
        with zipfile.ZipFile(blob_path, "r") as zf:
            info = _resolve_entry(zf, member_path)
            if ext in OFFICE_EXTS:
                if info.file_size > MAX_OFFICE_FILE_BYTES:
                    raise Invalid("压缩包内该文档超过 25 MB，请点击下载查看 / office entry exceeds 25 MB preview limit")
                with zf.open(info, "r") as fp:
                    raw = fp.read(MAX_OFFICE_FILE_BYTES + 1)
                if len(raw) > MAX_OFFICE_FILE_BYTES:
                    raise Invalid("压缩包内该文档超过 25 MB，请点击下载查看 / office entry exceeds 25 MB preview limit")
                parsed = extract_office_preview(raw, ext)
                return {
                    "path": info.filename,
                    "display_path": _safe_display_path(info.filename),
                    "size_bytes": info.file_size,
                    "truncated": parsed["truncated"],
                    "encoding": ext,
                    "kind": "office",
                    "notice": parsed["notice"],
                    "text": parsed["plain_text"],
                    "office": parsed,
                }

            if info.file_size > MAX_MEMBER_UNCOMPRESSED_BYTES:
                raise Invalid("压缩包内该文件过大，请下载查看 / entry too large to preview")
            with zf.open(info, "r") as fp:
                raw = fp.read(MAX_TEXT_PREVIEW_BYTES + 1)
    except (NotFound, Invalid):
        raise
    except (zipfile.BadZipFile, RuntimeError, OSError) as exc:
        raise Invalid("无法读取压缩包条目 / failed to read archive entry") from exc

    truncated = len(raw) > MAX_TEXT_PREVIEW_BYTES
    data = raw[:MAX_TEXT_PREVIEW_BYTES]
    if looks_binary(data[:8192]):
        raise Invalid("此条目为二进制文件，请下载查看 / binary entry cannot be previewed as text")
    text, encoding = _decode_bytes(data)
    return {
        "path": info.filename,
        "display_path": _safe_display_path(info.filename),
        "size_bytes": info.file_size,
        "truncated": truncated,
        "encoding": encoding,
        "kind": "text",
        "notice": None,
        "text": text,
    }


def read_zip_member_image(blob_path: Path, member_path: str) -> tuple[bytes, str]:
    """Read a raster image member directly from the ZIP stream and verify its magic bytes."""
    try:
        with zipfile.ZipFile(blob_path, "r") as zf:
            info = _resolve_entry(zf, member_path)
            if info.file_size > MAX_IMAGE_MEMBER_BYTES:
                raise Invalid("压缩包内该图片超过 16 MB，请下载查看 / image entry exceeds 16 MB preview limit")
            with zf.open(info, "r") as fp:
                raw = fp.read(MAX_IMAGE_MEMBER_BYTES + 1)
    except (NotFound, Invalid):
        raise
    except (zipfile.BadZipFile, RuntimeError, OSError) as exc:
        raise Invalid("无法读取压缩包图片 / failed to read archive image") from exc

    if len(raw) > MAX_IMAGE_MEMBER_BYTES:
        raise Invalid("压缩包内该图片超过 16 MB，请下载查看 / image entry exceeds 16 MB preview limit")
    mime = _sniff_raster_image(raw)
    if not mime:
        raise Invalid("该条目不是受支持的图片格式 / entry is not a supported raster image")
    return raw, mime


def _read_pdf_member_bytes(blob_path: Path, member_path: str) -> bytes:
    try:
        with zipfile.ZipFile(blob_path, "r") as zf:
            info = _resolve_entry(zf, member_path)
            if info.file_size > MAX_PDF_MEMBER_BYTES:
                raise Invalid("压缩包内该 PDF 超过 30 MB，请下载查看 / PDF entry exceeds 30 MB preview limit")
            with zf.open(info, "r") as fp:
                raw = fp.read(MAX_PDF_MEMBER_BYTES + 1)
    except (NotFound, Invalid):
        raise
    except (zipfile.BadZipFile, RuntimeError, OSError) as exc:
        raise Invalid("无法读取压缩包 PDF / failed to read archive PDF") from exc

    if len(raw) > MAX_PDF_MEMBER_BYTES:
        raise Invalid("压缩包内该 PDF 超过 30 MB，请下载查看 / PDF entry exceeds 30 MB preview limit")
    if not raw.startswith(b"%PDF-"):
        raise Invalid("该条目不是有效的 PDF 文档 / entry is not a valid PDF document")
    return raw


def _run_sandboxed_pdf_renderer(raw: bytes, args: list[str], *, timeout: int) -> bytes:
    """Run `pdf_render.py` in the same RLIMIT/semaphore child sandbox used for standalone PDFs."""
    import subprocess
    import tempfile
    import threading
    from ..config import get_settings
    from . import attachments as att_svc

    if att_svc._render_slots is None:
        att_svc._render_slots = threading.BoundedSemaphore(max(1, get_settings().thumbnail_max_concurrency))
    if not att_svc._render_slots.acquire(timeout=20):
        raise Invalid("PDF 预览繁忙，请稍后重试 / PDF preview renderer busy")
    try:
        with tempfile.TemporaryDirectory(prefix="zip-pdf-") as tmpdir:
            pdf_file = Path(tmpdir) / "entry.pdf"
            pdf_file.write_bytes(raw)
            try:
                proc = att_svc._run_preview(
                    att_svc.PDF_RENDERER, [args[0], str(pdf_file), *args[1:]], att_svc.PDF_LIMITS,
                    timeout=timeout,
                )
            except subprocess.TimeoutExpired as exc:
                raise Invalid("PDF 预览超时，请点击下载查看 / PDF preview timed out") from exc
            except att_svc.PreviewFailed as exc:
                raise Invalid("无法读取此 PDF，请点击下载查看 / cannot open this PDF") from exc
        if proc.returncode == 3:
            raise Invalid("PDF 有密码保护，无法在线预览，请点击下载查看 / PDF is password-protected")
        if proc.returncode == 4:
            raise NotFound("页码超出范围 / page out of range")
        if proc.returncode != 0 or not proc.stdout:
            raise Invalid("无法读取此 PDF，请点击下载查看 / cannot open this PDF")
        return proc.stdout
    finally:
        att_svc._render_slots.release()


def read_zip_member_pdf_info(blob_path: Path, member_path: str) -> dict[str, Any]:
    """Inspect page count of a PDF inside a ZIP inside an isolated child process."""
    import json

    raw = _read_pdf_member_bytes(blob_path, member_path)
    out = _run_sandboxed_pdf_renderer(raw, ["info"], timeout=15)
    data = json.loads(out.decode("utf-8"))
    if int(data.get("page_count") or 0) < 1:
        raise Invalid("PDF 没有可预览的页面 / PDF has no pages")
    return data


def render_zip_member_pdf_page(blob_path: Path, member_path: str, page: int, dpi: int = 140) -> bytes:
    """Rasterize a single 1-based page of a PDF inside a ZIP as WebP inside an isolated child process."""
    if page < 1:
        raise NotFound("页码超出范围 / page out of range")
    raw = _read_pdf_member_bytes(blob_path, member_path)
    clamped_dpi = max(72, min(int(dpi or 140), 220))
    return _run_sandboxed_pdf_renderer(
        raw,
        ["page", str(page), str(clamped_dpi), str(MAX_PDF_RENDER_PIXELS)],
        timeout=25,
    )


MAX_ZIP_DOWNLOAD_MEMBER_BYTES = 512 * 1024 * 1024


def prepare_zip_member_download(blob_path: Path, member_path: str) -> tuple[str, int, Iterator[bytes]]:
    """Validate and open a byte-bounded streaming reader for a single ZIP member."""
    try:
        zf = zipfile.ZipFile(blob_path, "r")
    except (zipfile.BadZipFile, OSError) as exc:
        raise Invalid("压缩包损坏或无法读取 / invalid or unreadable zip archive") from exc

    try:
        info = _resolve_entry(zf, member_path)
        if info.file_size > MAX_ZIP_DOWNLOAD_MEMBER_BYTES:
            zf.close()
            raise Invalid("压缩包单文件超出直接提取上限，请下载完整压缩包 / entry too large for direct extraction")
        fp = zf.open(info, "r")
    except (NotFound, Invalid):
        zf.close()
        raise
    except (zipfile.BadZipFile, RuntimeError, OSError) as exc:
        zf.close()
        raise Invalid("无法读取压缩包条目 / failed to read archive entry") from exc

    disp = _safe_display_path(info.filename).rstrip("/")
    filename = disp.rsplit("/", 1)[-1] or "download"
    declared_size = info.file_size

    def _chunks() -> Iterator[bytes]:
        emitted = 0
        cap = min(MAX_ZIP_DOWNLOAD_MEMBER_BYTES, max(declared_size, 0))
        try:
            while emitted < cap:
                buf = fp.read(min(65536, cap - emitted))
                if not buf:
                    break
                emitted += len(buf)
                yield buf
        finally:
            try:
                fp.close()
            finally:
                zf.close()

    return filename, declared_size, _chunks()
