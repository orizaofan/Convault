"""Text extraction and OCR for the content index, run as a separate, resource-limited process.

    python -m app.extraction   < {"path": ..., "kind": "pdf|docx|text|image", "limits": {...}}

The parent (services/content_index.py) starts one process per file with a clean environment (no
database or other credentials), CPU/memory/file-size limits and a wall-clock deadline, and kills
it on cancellation or deletion. This module therefore imports nothing from the application that
touches the database, and never writes files or opens network connections: OCR models ship
inside the rapidocr package and run locally (onnxruntime, CPU).

Output: one JSON object per line on stdout.
    {"event": "start", "pages": n | null}
    {"event": "segment", "page": p | null, "method": "text" | "ocr", "text": "..."}
    {"event": "progress", "done": i, "total": n}
    {"event": "end", "limit": null | "page_limit" | "ocr_page_limit" | "char_limit", "pages_total": n | null}
    {"event": "error", "code": "corrupt" | "encrypted" | "image_too_large" | ..., "detail": "..."}
"""

from __future__ import annotations

import codecs
import json
import re
import sys
import zipfile
from typing import Any
from xml.etree import ElementTree as ET

SEGMENT_CHARS = 2000  # text/DOCX are split into overlapping segments (PDF pages stay whole)
SEGMENT_OVERLAP = 200
MIN_PAGE_TEXT = 12  # a PDF page with fewer extracted characters is treated as scanned (OCR)
PIL_FORMATS = {"png": "PNG", "jpeg": "JPEG", "webp": "WEBP", "bmp": "BMP", "gif": "GIF"}


class Failed(Exception):
    def __init__(self, code: str, detail: str = ""):
        super().__init__(code)
        self.code, self.detail = code, detail


def emit(**event: Any) -> None:
    sys.stdout.write(json.dumps(event, ensure_ascii=False) + "\n")
    sys.stdout.flush()


class Budget:
    """Total extracted characters per file."""

    def __init__(self, max_chars: int):
        self.left = max_chars
        self.hit = False

    def take(self, text: str) -> str:
        if len(text) > self.left:
            text, self.hit = text[: self.left], True
        self.left -= len(text)
        return text


def segments(text: str):
    """Overlapping windows, so a term that crosses a boundary is still found within one segment."""
    if len(text) <= SEGMENT_CHARS:
        yield text
        return
    step = SEGMENT_CHARS - SEGMENT_OVERLAP
    for i in range(0, len(text) - SEGMENT_OVERLAP, step):
        yield text[i : i + SEGMENT_CHARS]


# ----------------------------------------------------------------- formats


def decode_text(raw: bytes) -> str:
    for bom, enc in ((codecs.BOM_UTF8, "utf-8-sig"), (codecs.BOM_UTF16_LE, "utf-16"), (codecs.BOM_UTF16_BE, "utf-16")):
        if raw.startswith(bom):
            return raw.decode(enc, errors="replace")
    for enc in ("utf-8", "gb18030"):  # GB18030 covers GBK/GB2312, common for Chinese .txt files
        try:
            return raw.decode(enc)
        except UnicodeDecodeError:
            pass
    return raw.decode("utf-8", errors="replace")


def _binary(text: str) -> bool:
    sample = text[:65536]
    bad = sum(1 for c in sample if c == "\ufffd" or (ord(c) < 32 and c not in "\t\n\r\f"))
    return bad > max(8, len(sample) // 100)


def extract_text(path: str, limits: dict, budget: Budget) -> None:
    with open(path, "rb") as f:
        raw = f.read(limits["max_text_bytes"] + 1)
    if len(raw) > limits["max_text_bytes"]:
        raise Failed("too_large")
    text = decode_text(raw)
    if not raw.startswith((codecs.BOM_UTF16_LE, codecs.BOM_UTF16_BE)) and b"\x00" in raw[:65536] or _binary(text):
        raise Failed("corrupt", "binary data, not text")  # e.g. a binary file renamed to .txt
    emit(event="start", pages=None)
    for seg in segments(budget.take(text)):
        emit(event="segment", page=None, method="text", text=seg)
    emit(event="end", limit="char_limit" if budget.hit else None, pages_total=None)


W = "{http://schemas.openxmlformats.org/wordprocessingml/2006/main}"
DOCX_PARTS = ("word/document.xml", "word/footnotes.xml", "word/endnotes.xml")


def extract_docx(path: str, limits: dict, budget: Budget) -> None:
    try:
        z = zipfile.ZipFile(path)
        names = set(z.namelist())
    except (zipfile.BadZipFile, OSError) as e:
        raise Failed("corrupt", type(e).__name__) from e
    if "word/document.xml" not in names:
        raise Failed("corrupt", "no word/document.xml")
    emit(event="start", pages=None)
    paragraphs: list[str] = []
    for part in DOCX_PARTS:
        if part not in names:
            continue
        if z.getinfo(part).file_size > limits["max_docx_xml_bytes"]:  # zip bomb guard
            raise Failed("too_large", f"{part} expands beyond the limit")
        buf: list[str] = []
        try:
            with z.open(part) as f:
                # Paragraphs (body, tables, text boxes) in document order; entities are not expanded.
                for _, el in ET.iterparse(f, events=("end",)):
                    tag = el.tag
                    if tag == W + "t":
                        buf.append(el.text or "")
                    elif tag == W + "tab":
                        buf.append("\t")
                    elif tag in (W + "br", W + "cr"):
                        buf.append("\n")
                    elif tag == W + "p":
                        if buf:
                            paragraphs.append("".join(buf))
                        buf = []
                        el.clear()
        except ET.ParseError as e:
            raise Failed("corrupt", f"XML: {e}") from e
    text = budget.take("\n".join(paragraphs))
    for seg in segments(text):
        emit(event="segment", page=None, method="text", text=seg)
    emit(event="end", limit="char_limit" if budget.hit else None, pages_total=None)


_DRAWING_A = "{http://schemas.openxmlformats.org/drawingml/2006/main}"
_SLIDE_RE = re.compile(r"^ppt/slides/slide(\d+)\.xml$")
_SHEET_RE = re.compile(r"^xl/worksheets/sheet(\d+)\.xml$")


def _extract_drawing_xml(zf: zipfile.ZipFile, part: str, max_xml_bytes: int) -> str:
    if zf.getinfo(part).file_size > max_xml_bytes:
        raise Failed("too_large", f"{part} expands beyond the limit")
    paragraphs: list[str] = []
    buf: list[str] = []
    try:
        with zf.open(part) as f:
            for _, el in ET.iterparse(f, events=("end",)):
                tag = el.tag
                if tag == _DRAWING_A + "t":
                    buf.append(el.text or "")
                elif tag == _DRAWING_A + "br":
                    buf.append("\n")
                elif tag == _DRAWING_A + "p":
                    if buf:
                        paragraphs.append("".join(buf))
                    buf = []
                    el.clear()
    except ET.ParseError as e:
        raise Failed("corrupt", f"XML: {e}") from e
    if buf:
        paragraphs.append("".join(buf))
    return "\n".join(p for p in paragraphs if p.strip())


def extract_pptx(path: str, limits: dict, budget: Budget) -> None:
    try:
        z = zipfile.ZipFile(path)
        names = z.namelist()
    except (zipfile.BadZipFile, OSError) as e:
        raise Failed("corrupt", type(e).__name__) from e
    name_set = set(names)
    slides: list[tuple[int, str]] = []
    for n in names:
        m = _SLIDE_RE.match(n)
        if m:
            slides.append((int(m.group(1)), n))
    slides.sort(key=lambda x: x[0])
    if not slides:
        raise Failed("corrupt", "no ppt/slides/slide*.xml")

    max_xml = limits["max_docx_xml_bytes"]
    max_pages = limits.get("max_pdf_pages", 1000)
    total = len(slides)
    take_slides = slides[:max_pages]
    emit(event="start", pages=total)
    limit = "page_limit" if len(take_slides) < total else None

    for idx, (slide_num, part) in enumerate(take_slides, 1):
        pieces = [_extract_drawing_xml(z, part, max_xml)]
        notes_part = f"ppt/notesSlides/notesSlide{slide_num}.xml"
        if notes_part in name_set:
            notes_txt = _extract_drawing_xml(z, notes_part, max_xml)
            if notes_txt:
                pieces.append(notes_txt)
        slide_text = budget.take("\n".join(p for p in pieces if p).strip())
        if slide_text:
            for seg in segments(slide_text):
                emit(event="segment", page=slide_num, method="text", text=seg)
        emit(event="progress", done=idx, total=len(take_slides))
        if budget.hit:
            limit = "char_limit"
            break
    emit(event="end", limit=limit, pages_total=total)


def _xlsx_local(tag: str) -> str:
    return tag.rsplit("}", 1)[-1] if "}" in tag else tag


def _load_xlsx_shared_strings(z: zipfile.ZipFile, max_xml: int) -> list[str]:
    if "xl/sharedStrings.xml" not in z.namelist():
        return []
    if z.getinfo("xl/sharedStrings.xml").file_size > max_xml:
        raise Failed("too_large", "xl/sharedStrings.xml expands beyond the limit")
    strings: list[str] = []
    buf: list[str] = []
    try:
        with z.open("xl/sharedStrings.xml") as f:
            for _, el in ET.iterparse(f, events=("end",)):
                loc = _xlsx_local(el.tag)
                if loc == "t":
                    buf.append(el.text or "")
                elif loc == "si":
                    strings.append("".join(buf))
                    buf = []
                    el.clear()
    except ET.ParseError as e:
        raise Failed("corrupt", f"XML: {e}") from e
    return strings


def _load_xlsx_sheet_names(z: zipfile.ZipFile, max_xml: int) -> list[str]:
    if "xl/workbook.xml" not in z.namelist():
        return []
    if z.getinfo("xl/workbook.xml").file_size > max_xml:
        return []
    names: list[str] = []
    try:
        with z.open("xl/workbook.xml") as f:
            for _, el in ET.iterparse(f, events=("end",)):
                if _xlsx_local(el.tag) == "sheet":
                    nm = el.attrib.get("name")
                    if nm:
                        names.append(nm)
                    el.clear()
    except ET.ParseError:
        return []
    return names


def extract_xlsx(path: str, limits: dict, budget: Budget) -> None:
    try:
        z = zipfile.ZipFile(path)
        names = z.namelist()
    except (zipfile.BadZipFile, OSError) as e:
        raise Failed("corrupt", type(e).__name__) from e
    sheets: list[tuple[int, str]] = []
    for n in names:
        m = _SHEET_RE.match(n)
        if m:
            sheets.append((int(m.group(1)), n))
    sheets.sort(key=lambda x: x[0])
    if not sheets:
        raise Failed("corrupt", "no xl/worksheets/sheet*.xml")

    max_xml = limits["max_docx_xml_bytes"]
    shared = _load_xlsx_shared_strings(z, max_xml)
    sheet_titles = _load_xlsx_sheet_names(z, max_xml)
    total = len(sheets)
    emit(event="start", pages=total)
    limit: str | None = None

    for idx, (sheet_num, part) in enumerate(sheets, 1):
        if z.getinfo(part).file_size > max_xml:
            raise Failed("too_large", f"{part} expands beyond the limit")
        rows_out: list[str] = []
        title = sheet_titles[idx - 1] if idx - 1 < len(sheet_titles) else f"Sheet {sheet_num}"
        rows_out.append(f"[{title}]")
        cur_row: list[str] = []
        cur_cell_type = ""
        cur_cell_text: list[str] = []
        try:
            with z.open(part) as f:
                for ev, el in ET.iterparse(f, events=("start", "end")):
                    loc = _xlsx_local(el.tag)
                    if ev == "start":
                        if loc == "row":
                            cur_row = []
                        elif loc == "c":
                            cur_cell_type = el.attrib.get("t", "")
                            cur_cell_text = []
                    else:
                        if loc in ("v", "t") and el.text:
                            cur_cell_text.append(el.text)
                        elif loc == "c":
                            raw_val = "".join(cur_cell_text).strip()
                            if raw_val:
                                if cur_cell_type == "s":
                                    try:
                                        val = shared[int(raw_val)]
                                    except (ValueError, IndexError):
                                        val = raw_val
                                else:
                                    val = raw_val
                                if val.strip():
                                    cur_row.append(val.strip())
                            el.clear()
                        elif loc == "row":
                            if cur_row:
                                rows_out.append("\t".join(cur_row))
                            cur_row = []
                            el.clear()
        except ET.ParseError as e:
            raise Failed("corrupt", f"XML: {e}") from e

        sheet_text = budget.take("\n".join(rows_out))
        if sheet_text.strip():
            for seg in segments(sheet_text):
                emit(event="segment", page=idx, method="text", text=seg)
        emit(event="progress", done=idx, total=total)
        if budget.hit:
            limit = "char_limit"
            break
    emit(event="end", limit=limit, pages_total=total)


_ocr = None


def ocr_image(im, limits: dict) -> str:  # noqa: ANN001
    """Chinese + English OCR (RapidOCR, PP-OCR models bundled with the package). Lines top to bottom."""
    global _ocr
    import numpy as np

    if _ocr is None:
        from rapidocr import RapidOCR

        _ocr = RapidOCR(params={
            "Global.log_level": "critical",
            "EngineConfig.onnxruntime.intra_op_num_threads": int(limits.get("ocr_threads", 2)),
            "EngineConfig.onnxruntime.inter_op_num_threads": 1,
        })
    if im.mode != "RGB":
        im = im.convert("RGB")
    r = _ocr(np.asarray(im))
    if not getattr(r, "txts", None) and max(im.size) > 1200:
        # The detector misses a little text on a large, mostly empty canvas (e.g. one line on an
        # A4 scan at 200 dpi) but finds it at half the size: one cheap retry.
        half = im.resize((im.width // 2, im.height // 2))
        r = _ocr(np.asarray(half))
        half.close()
    return "\n".join(t for t in (getattr(r, "txts", None) or ()) if t)


def extract_image(path: str, limits: dict, budget: Budget, fmt: str) -> None:
    from PIL import Image

    Image.MAX_IMAGE_PIXELS = limits["max_image_pixels"]
    try:
        im = Image.open(path, formats=[PIL_FORMATS[fmt]])
        if im.width * im.height > limits["max_image_pixels"]:
            raise Failed("image_too_large", f"{im.width}x{im.height}")
        im.seek(0)
        im.load()
    except Failed:
        raise
    except Image.DecompressionBombError as e:
        raise Failed("image_too_large", str(e)[:200]) from e
    except Exception as e:  # noqa: BLE001 — any decoder failure
        raise Failed("corrupt", type(e).__name__) from e
    emit(event="start", pages=None)
    text = budget.take(ocr_image(im, limits))
    if text:
        emit(event="segment", page=None, method="ocr", text=text)
    emit(event="end", limit="char_limit" if budget.hit else None, pages_total=None)


def _has_image(page) -> bool:  # noqa: ANN001
    import pypdfium2.raw as pdfium_c

    return any(o.type == pdfium_c.FPDF_PAGEOBJ_IMAGE for o in page.get_objects(max_depth=3))


def extract_pdf(path: str, limits: dict, budget: Budget) -> None:
    import pypdfium2 as pdfium

    try:
        pdf = pdfium.PdfDocument(path)
    except pdfium.PdfiumError as e:
        msg = str(e)
        raise Failed("encrypted" if "password" in msg.lower() else "corrupt", msg[:200]) from e
    total = len(pdf)
    pages = min(total, limits["max_pdf_pages"])
    emit(event="start", pages=total)
    ocr_left = limits["max_ocr_pages"]
    limit = "page_limit" if pages < total else None
    for i in range(pages):
        page = pdf[i]
        try:
            tp = page.get_textpage()
            text = tp.get_text_bounded() or ""
            tp.close()
        except pdfium.PdfiumError:
            text = ""
        method = "text"
        # A page with (almost) no text layer but an image on it is a scan: recognise it.
        if len("".join(text.split())) < MIN_PAGE_TEXT and _has_image(page):
            if ocr_left > 0:
                ocr_left -= 1
                w, h = page.get_size()
                # ~200 dpi, but never more pixels than an image we would accept
                scale = min(200 / 72, (limits["max_render_pixels"] / max(1.0, w * h)) ** 0.5)
                im = page.render(scale=scale).to_pil()
                ocr = ocr_image(im, limits)
                im.close()
                if ocr.strip():
                    text, method = (text.strip() + "\n" + ocr) if text.strip() else ocr, "ocr"
            elif limit is None:
                limit = "ocr_page_limit"
        page.close()
        text = budget.take(text)
        if text.strip():
            emit(event="segment", page=i + 1, method=method, text=text)
        emit(event="progress", done=i + 1, total=pages)
        if budget.hit:
            limit = "char_limit"
            break
    emit(event="end", limit=limit, pages_total=total)


def main() -> int:
    job = json.loads(sys.stdin.read())
    path, kind, limits = job["path"], job["kind"], job["limits"]
    budget = Budget(limits["max_chars"])
    try:
        if kind == "text":
            extract_text(path, limits, budget)
        elif kind == "docx":
            extract_docx(path, limits, budget)
        elif kind == "pptx":
            extract_pptx(path, limits, budget)
        elif kind == "xlsx":
            extract_xlsx(path, limits, budget)
        elif kind == "pdf":
            extract_pdf(path, limits, budget)
        elif kind.startswith("image/"):
            extract_image(path, limits, budget, kind.split("/", 1)[1])
        else:
            raise Failed("unsupported_type", kind)
    except Failed as e:
        emit(event="error", code=e.code, detail=e.detail)
        return 0
    except MemoryError:
        emit(event="error", code="memory", detail="")
        return 0
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
