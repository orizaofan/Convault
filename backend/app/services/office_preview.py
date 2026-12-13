"""Safe, dependency-free in-memory structured preview for OOXML (.pptx / .docx / .xlsx).

Shared by standalone Office attachment preview (`GET /api/attachments/{id}/office`)
and Office documents nested inside `.zip` archives (`archive_preview.py`).
Never writes anything to disk and guards against XML expansion bombs.
"""

from __future__ import annotations

import io
import re
import xml.etree.ElementTree as ET
import zipfile
from pathlib import Path
from typing import Any, BinaryIO

from .conversations import Invalid

MAX_OFFICE_FILE_BYTES = 25 * 1024 * 1024  # 25 MB max file size for in-app preview
MAX_OFFICE_XML_BYTES = 20 * 1024 * 1024  # 20 MB XML expansion guard per OOXML part
MAX_OFFICE_PREVIEW_CHARS = 200_000
MAX_PPTX_SLIDES = 200
MAX_XLSX_SHEETS = 50
MAX_XLSX_ROWS_PER_SHEET = 500
MAX_XLSX_COLS = 60

OFFICE_EXTS = ("pptx", "docx", "xlsx")
OFFICE_MIME_TO_KIND = {
    "application/vnd.openxmlformats-officedocument.presentationml.presentation": "pptx",
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document": "docx",
    "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": "xlsx",
}

_SLIDE_RE = re.compile(r"^ppt/slides/slide(\d+)\.xml$")
_SHEET_RE = re.compile(r"^xl/worksheets/sheet(\d+)\.xml$")
_CELL_COL_RE = re.compile(r"^([A-Za-z]+)")


def office_kind_for(original_name: str, detected_mime: str | None) -> str | None:
    """Return 'pptx' | 'docx' | 'xlsx' for an OOXML file, or None."""
    if detected_mime in OFFICE_MIME_TO_KIND:
        return OFFICE_MIME_TO_KIND[detected_mime]
    # libmagic sometimes detects OOXML files as generic application/zip.
    if detected_mime in (None, "application/zip", "application/octet-stream"):
        low = original_name.lower()
        for ext in OFFICE_EXTS:
            if low.endswith(f".{ext}"):
                return ext
    return None


def _xml_local(tag: str) -> str:
    return tag.rsplit("}", 1)[-1] if "}" in tag else tag


def _col_index(cell_ref: str) -> int | None:
    m = _CELL_COL_RE.match(cell_ref or "")
    if not m:
        return None
    idx = 0
    for ch in m.group(1).upper():
        idx = idx * 26 + (ord(ch) - ord("A") + 1)
    return idx - 1


class _BoundedZipPart:
    """Enforce `MAX_OFFICE_XML_BYTES` on actual decompressed bytes, defeating spoofed ZipInfo headers."""

    def __init__(self, raw_stream, limit: int = MAX_OFFICE_XML_BYTES):  # noqa: ANN001
        self._fp = raw_stream
        self._limit = limit
        self._seen = 0

    def read(self, size: int = -1) -> bytes:
        if size == 0:
            return b""
        want = self._limit + 1 - self._seen if size < 0 else min(size, self._limit + 1 - self._seen)
        chunk = self._fp.read(max(1, want))
        self._seen += len(chunk)
        if self._seen > self._limit:
            raise Invalid("文档 XML 解压体积超出预览限制 / decompressed XML exceeds preview limit")
        return chunk

    def __enter__(self):
        return self

    def __exit__(self, *exc):  # noqa: ANN002
        self._fp.close()


def _open_bounded_xml(z: zipfile.ZipFile, part: str, limit: int = MAX_OFFICE_XML_BYTES) -> _BoundedZipPart:
    if z.getinfo(part).file_size > limit:
        raise Invalid("文档 XML 体积超出预览限制 / document XML exceeds preview limit")
    return _BoundedZipPart(z.open(part), limit)


def _extract_drawing_xml(z: zipfile.ZipFile, part: str) -> str:
    paragraphs: list[str] = []
    buf: list[str] = []
    try:
        with _open_bounded_xml(z, part) as f:
            for _, el in ET.iterparse(f, events=("end",)):
                loc = _xml_local(el.tag)
                if loc == "t" and el.text:
                    buf.append(el.text)
                elif loc == "br":
                    buf.append("\n")
                elif loc == "p":
                    paragraphs.append("".join(buf))
                    buf = []
                    el.clear()
    except ET.ParseError as exc:
        raise Invalid("文档内容损坏，无法预览 / malformed office XML") from exc
    if buf:
        paragraphs.append("".join(buf))
    return "\n".join(p.strip() for p in paragraphs if p.strip())


def _extract_pptx(z: zipfile.ZipFile) -> dict[str, Any]:
    names = z.namelist()
    name_set = set(names)
    slides_meta: list[tuple[int, str]] = []
    for n in names:
        m = _SLIDE_RE.match(n)
        if m:
            slides_meta.append((int(m.group(1)), n))
    slides_meta.sort(key=lambda x: x[0])
    if not slides_meta:
        raise Invalid("未在 PPTX 中找到幻灯片内容 / no slides found in PPTX")

    total_pages = len(slides_meta)
    truncated = total_pages > MAX_PPTX_SLIDES
    slides_out: list[dict[str, Any]] = []
    plain_chunks: list[str] = []
    used = 0

    for slide_num, part in slides_meta[:MAX_PPTX_SLIDES]:
        body = _extract_drawing_xml(z, part)
        notes_part = f"ppt/notesSlides/notesSlide{slide_num}.xml"
        notes = _extract_drawing_xml(z, notes_part) if notes_part in name_set else ""
        if used + len(body) + len(notes) > MAX_OFFICE_PREVIEW_CHARS:
            rem = max(0, MAX_OFFICE_PREVIEW_CHARS - used)
            body = body[:rem]
            notes = ""
            truncated = True
        slides_out.append({"page": slide_num, "text": body, "notes": notes})
        lines = [f"── 第 {slide_num} 页 / Slide {slide_num} ──"]
        if body:
            lines.append(body)
        if notes:
            lines.append(f"[备注 / Notes]\n{notes}")
        if not body and not notes:
            lines.append("（本页无提取文本，可能以图片或图形为主）")
        plain_chunks.append("\n".join(lines))
        used += len(body) + len(notes)
        if truncated:
            break

    return {
        "kind": "pptx",
        "total_pages": total_pages,
        "truncated": truncated,
        "notice": f"已提取 PPTX 共 {total_pages} 页幻灯片文字与备注（完整版式与图片可下载原文件查看）",
        "slides": slides_out,
        "plain_text": "\n\n".join(plain_chunks),
    }


def _extract_docx(z: zipfile.ZipFile) -> dict[str, Any]:
    if "word/document.xml" not in z.namelist():
        raise Invalid("未在 DOCX 中找到正文内容 / no word/document.xml")
    if z.getinfo("word/document.xml").file_size > MAX_OFFICE_XML_BYTES:
        raise Invalid("DOCX 正文体积超出预览限制 / DOCX XML exceeds preview limit")

    paragraphs: list[str] = []
    buf: list[str] = []
    used = 0
    truncated = False
    try:
        with _open_bounded_xml(z, "word/document.xml") as f:
            for _, el in ET.iterparse(f, events=("end",)):
                loc = _xml_local(el.tag)
                if loc == "t" and el.text:
                    buf.append(el.text)
                elif loc == "tab":
                    buf.append("\t")
                elif loc in ("br", "cr"):
                    buf.append("\n")
                elif loc == "p":
                    line = "".join(buf).strip()
                    buf = []
                    el.clear()
                    if line:
                        if used + len(line) > MAX_OFFICE_PREVIEW_CHARS:
                            paragraphs.append(line[: max(0, MAX_OFFICE_PREVIEW_CHARS - used)])
                            truncated = True
                            break
                        paragraphs.append(line)
                        used += len(line) + 1
    except ET.ParseError as exc:
        raise Invalid("DOCX 正文 XML 损坏 / malformed DOCX XML") from exc
    if buf and not truncated:
        tail = "".join(buf).strip()
        if tail:
            paragraphs.append(tail)

    plain = "\n\n".join(paragraphs) if paragraphs else "（未提取到正文文字，可下载原文件查看）"
    return {
        "kind": "docx",
        "truncated": truncated,
        "notice": "已提取 DOCX 正文文字（完整排版与嵌入图片可下载原文件查看）",
        "paragraphs": paragraphs,
        "plain_text": plain,
    }


def _extract_xlsx(z: zipfile.ZipFile) -> dict[str, Any]:
    names = z.namelist()
    sheets_meta: list[tuple[int, str]] = []
    for n in names:
        m = _SHEET_RE.match(n)
        if m:
            sheets_meta.append((int(m.group(1)), n))
    sheets_meta.sort(key=lambda x: x[0])
    if not sheets_meta:
        raise Invalid("未在 XLSX 中找到工作表 / no worksheets found in XLSX")

    shared: list[str] = []
    if "xl/sharedStrings.xml" in names and z.getinfo("xl/sharedStrings.xml").file_size <= MAX_OFFICE_XML_BYTES:
        sbuf: list[str] = []
        try:
            with _open_bounded_xml(z, "xl/sharedStrings.xml") as f:
                for _, el in ET.iterparse(f, events=("end",)):
                    loc = _xml_local(el.tag)
                    if loc == "t":
                        sbuf.append(el.text or "")
                    elif loc == "si":
                        shared.append("".join(sbuf))
                        sbuf = []
                        el.clear()
        except ET.ParseError:
            shared = []

    sheet_titles: list[str] = []
    if "xl/workbook.xml" in names and z.getinfo("xl/workbook.xml").file_size <= MAX_OFFICE_XML_BYTES:
        try:
            with _open_bounded_xml(z, "xl/workbook.xml") as f:
                for _, el in ET.iterparse(f, events=("end",)):
                    if _xml_local(el.tag) == "sheet":
                        nm = el.attrib.get("name")
                        if nm:
                            sheet_titles.append(nm)
                        el.clear()
        except ET.ParseError:
            sheet_titles = []

    total_sheets = len(sheets_meta)
    truncated = total_sheets > MAX_XLSX_SHEETS
    sheets_out: list[dict[str, Any]] = []
    plain_chunks: list[str] = []
    used = 0

    for idx, (sheet_num, part) in enumerate(sheets_meta[:MAX_XLSX_SHEETS], 1):
        if z.getinfo(part).file_size > MAX_OFFICE_XML_BYTES:
            raise Invalid("XLSX 工作表体积超出预览限制 / worksheet XML exceeds preview limit")
        title = sheet_titles[idx - 1] if idx - 1 < len(sheet_titles) else f"Sheet {sheet_num}"
        rows: list[list[str]] = []
        truncated_rows = False
        cur_row: list[str] = []
        cur_type = ""
        cur_ref = ""
        cur_text: list[str] = []
        try:
            with _open_bounded_xml(z, part) as f:
                for ev, el in ET.iterparse(f, events=("start", "end")):
                    loc = _xml_local(el.tag)
                    if ev == "start":
                        if loc == "row":
                            cur_row = []
                        elif loc == "c":
                            cur_type = el.attrib.get("t", "")
                            cur_ref = el.attrib.get("r", "")
                            cur_text = []
                    else:
                        if loc in ("v", "t") and el.text:
                            cur_text.append(el.text)
                        elif loc == "c":
                            rv = "".join(cur_text).strip()
                            val = ""
                            if rv:
                                if cur_type == "s":
                                    try:
                                        val = shared[int(rv)]
                                    except (ValueError, IndexError):
                                        val = rv
                                else:
                                    val = rv
                            cidx = _col_index(cur_ref)
                            if cidx is not None and cidx < MAX_XLSX_COLS:
                                while len(cur_row) <= cidx:
                                    cur_row.append("")
                                cur_row[cidx] = val.strip()
                            elif len(cur_row) < MAX_XLSX_COLS and val.strip():
                                cur_row.append(val.strip())
                            el.clear()
                        elif loc == "row":
                            # Trim trailing empty cells
                            while cur_row and cur_row[-1] == "":
                                cur_row.pop()
                            if cur_row:
                                if len(rows) >= MAX_XLSX_ROWS_PER_SHEET:
                                    truncated_rows = True
                                    truncated = True
                                    el.clear()
                                    break
                                row_chars = sum(len(c) + 1 for c in cur_row)
                                if used + row_chars > MAX_OFFICE_PREVIEW_CHARS:
                                    truncated_rows = True
                                    truncated = True
                                    el.clear()
                                    break
                                rows.append(cur_row)
                                used += row_chars
                            cur_row = []
                            el.clear()
        except ET.ParseError as exc:
            raise Invalid("XLSX 工作表 XML 损坏 / malformed worksheet XML") from exc

        sheets_out.append({"name": title, "rows": rows, "truncated_rows": truncated_rows})
        plain_lines = [f"── {title} ──", *("\t".join(r) for r in rows)]
        plain_chunks.append("\n".join(plain_lines))

    return {
        "kind": "xlsx",
        "total_sheets": total_sheets,
        "truncated": truncated,
        "notice": f"已提取 XLSX 共 {total_sheets} 个工作表（完整公式与样式可下载原文件查看）",
        "sheets": sheets_out,
        "plain_text": "\n\n".join(plain_chunks),
    }


def extract_office_preview(source: Path | BinaryIO | bytes, kind: str) -> dict[str, Any]:
    """Extract structured preview payload from a .pptx / .docx / .xlsx path, stream, or bytes."""
    if kind not in OFFICE_EXTS:
        raise Invalid("不支持的 Office 文档格式 / unsupported office document type")
    if isinstance(source, Path):
        if not source.is_file():
            raise Invalid("原文件不存在 / source file not found")
        if source.stat().st_size > MAX_OFFICE_FILE_BYTES:
            raise Invalid("文档超过 25 MB，请下载原文件查看 / office file exceeds 25 MB preview limit")
        fp: Path | BinaryIO = source
    elif isinstance(source, (bytes, bytearray)):
        if len(source) > MAX_OFFICE_FILE_BYTES:
            raise Invalid("文档超过 25 MB，请下载原文件查看 / office file exceeds 25 MB preview limit")
        fp = io.BytesIO(source)
    else:
        fp = source

    try:
        with zipfile.ZipFile(fp, "r") as z:
            if kind == "pptx":
                return _extract_pptx(z)
            if kind == "docx":
                return _extract_docx(z)
            return _extract_xlsx(z)
    except Invalid:
        raise
    except (zipfile.BadZipFile, OSError) as exc:
        raise Invalid(f"{kind.upper()} 文件损坏或无法读取 / invalid {kind.upper()} file") from exc
