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
from contextlib import closing
from typing import Any
from xml.etree import ElementTree as ET

SEGMENT_CHARS = 2000  # text/DOCX are split into overlapping segments (PDF pages stay whole)
SEGMENT_OVERLAP = 200
PREVIEW_EDGE = 1800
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
    if "reading" in limits:
        return emit_reading(limits, text)
    for seg in segments(budget.take(text)):
        emit(event="segment", page=None, method="text", text=seg)
    emit(event="end", limit="char_limit" if budget.hit else None, pages_total=None)


W = "{http://schemas.openxmlformats.org/wordprocessingml/2006/main}"
DOCX_PARTS = ("word/document.xml", "word/footnotes.xml", "word/endnotes.xml")


def _heading_level(paragraph) -> int | None:
    props = paragraph.find(W + "pPr")
    if props is None:
        return None
    outline = props.find(W + "outlineLvl")
    if outline is not None:
        value = outline.get(W + "val", "")
        return int(value) if len(value) == 1 and value in "012345678" else None
    style = props.find(W + "pStyle")
    if style is not None:
        match = re.fullmatch(r"(?:heading|标题)\s*([1-9])", style.get(W + "val", ""), re.I)
        if match:
            return int(match[1]) - 1
    return None


def _docx_reading(limits: dict, paragraphs: list[str], headings: list[tuple[int, int]]) -> None:
    """Offsets are relative to the selected section, including nested headings."""
    section = limits["reading"].get("section")
    if not section:
        return emit_reading(limits, "\n".join(paragraphs))
    query = " ".join(section.casefold().split())
    exact, partial = [], []
    for index, level in headings:
        title = " ".join(paragraphs[index].casefold().split())
        if query in title:
            (exact if title == query else partial).append((index, level))
    matches = exact or partial
    if len(matches) != 1:
        # Give the caller a bounded outline instead of silently picking a duplicate.
        return emit_reading(limits, "", issue="ambiguous_section" if matches else "unknown_section",
                            headings=[paragraphs[i][:100] for i, _ in (matches or headings)[:24]])
    start, level = matches[0]
    stop = next((i for i, depth in headings if i > start and depth <= level), len(paragraphs))
    return emit_reading(limits, "\n".join(paragraphs[start:stop]), section=paragraphs[start][:160])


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
    cells: list[str] = []
    headings: list[tuple[int, int]] = []
    by_section = limits.get("reading", {}).get("section")
    for part in DOCX_PARTS:
        if by_section and part != "word/document.xml":
            continue
        if part not in names:
            continue
        if z.getinfo(part).file_size > limits["max_docx_xml_bytes"]:  # zip bomb guard
            raise Failed("too_large", f"{part} expands beyond the limit")
        buf: list[str] = []
        try:
            with z.open(part) as f:
                # Paragraphs (body, tables, text boxes) in document order; entities are not expanded.
                in_cell = False
                for event, el in ET.iterparse(f, events=("start", "end")):
                    tag = el.tag
                    if event == "start":
                        if tag == W + "tc" and "reading" in limits:
                            in_cell = True
                        continue
                    if tag == W + "t":
                        buf.append(el.text or "")
                    elif tag == W + "tab":
                        buf.append("\t")
                    elif tag in (W + "br", W + "cr"):
                        buf.append("\n")
                    elif tag == W + "tc" and "reading" in limits:
                        in_cell = False
                        cells.append("".join(buf).removesuffix(" "))
                        buf = []
                        el.clear()
                    elif tag == W + "tr" and "reading" in limits:
                        paragraphs.append("\t".join(cells))
                        cells = []
                        el.clear()
                    elif tag == W + "p":
                        if in_cell:
                            buf.append(" ")
                            continue
                        if buf:
                            if by_section and (level := _heading_level(el)) is not None:
                                headings.append((len(paragraphs), level))
                            paragraphs.append("".join(buf))
                        buf = []
                        el.clear()
        except ET.ParseError as e:
            raise Failed("corrupt", f"XML: {e}") from e
    if "reading" in limits:
        return _docx_reading(limits, paragraphs, headings)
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


READ_CHARS = 6000


def emit_reading(limits: dict, text: str, method: str = "text", **meta: Any) -> None:
    """Unlike the overlapping search segments, task reads page through an exact source."""
    start = limits["reading"]["text_offset"]
    cap = limits["max_chars"]
    if len(text) > cap:
        text = text[:cap]
        meta["limit"] = "char_limit"
    end = start + READ_CHARS
    emit(event="reading", data=dict(method=method, text=text[start:end], text_offset=start,
                                    next_text_offset=end if end < len(text) else None, **meta))
    emit(event="end", limit=None, pages_total=meta.get("pages_total"))


def _cell_position(address: str) -> tuple[int, int]:
    m = re.fullmatch(r"([A-Z]{1,3})([1-9][0-9]{0,6})", address.upper())
    if not m:
        raise Failed("invalid_range")
    col = 0
    for letter in m[1]:
        col = col * 26 + ord(letter) - 64
    if col > 16384 or int(m[2]) > 1048576:
        raise Failed("invalid_range")
    return int(m[2]), col


def _workbook_sheets(z: zipfile.ZipFile, max_xml: int) -> list[tuple[str, str]]:
    # The tab order need not match the numeric suffix of sheetN.xml.
    import posixpath

    def xml(part):
        if z.getinfo(part).file_size > max_xml:
            raise Failed("too_large")
        return ET.fromstring(z.read(part))

    try:
        paths = {el.get("Id"): posixpath.normpath(posixpath.join("xl", el.get("Target", ""))).lstrip("/")
                 for el in xml("xl/_rels/workbook.xml.rels")
                 if el.get("Type", "").endswith("/worksheet") and el.get("TargetMode") != "External"}
        sheets = []
        for el in xml("xl/workbook.xml").iter():
            if _xlsx_local(el.tag) == "sheet":
                rel = next((v for k, v in el.attrib.items() if k.endswith("}id")), None)
                if rel in paths:
                    sheets.append((el.attrib["name"], paths[rel]))
        if not sheets:
            raise Failed("corrupt")
        return sheets
    except (KeyError, ET.ParseError) as exc:
        raise Failed("corrupt") from exc


def read_worksheet(z: zipfile.ZipFile, limits: dict) -> None:
    opts = limits["reading"]
    max_xml = limits["max_docx_xml_bytes"]
    tabs = _workbook_sheets(z, max_xml)
    sheet = opts["sheet"] or tabs[0][0]
    part = dict(tabs).get(sheet)
    names = [title for title, _ in tabs[:100]]
    if part is None:
        emit_reading(limits, "", sheets=names, issue="unknown_sheet")
        return
    if z.getinfo(part).file_size > max_xml:
        raise Failed("too_large")
    bounds = opts["cell_range"]
    first, last = (1, 1), (1048576, 16384)
    if bounds:
        start, sep, end = bounds.partition(":")
        first, last = _cell_position(start), _cell_position(end if sep else start)
        if first[0] > last[0] or first[1] > last[1]:
            raise Failed("invalid_range")
    shared = _load_xlsx_shared_strings(z, max_xml)
    lines = []
    length = 0
    # Preserve coordinates even across empty cells. Never evaluate a workbook formula.
    with z.open(part) as stream:
        for _, cell in ET.iterparse(stream, events=("end",)):
            tag = _xlsx_local(cell.tag)
            if tag == "row":
                cell.clear()
            if tag != "c":
                continue
            addr = cell.get("r", "")
            r, c = _cell_position(addr)
            if r > last[0]:
                break
            if r < first[0] or not first[1] <= c <= last[1]:
                continue
            value = cell.findtext("{*}v")
            formula = cell.find("{*}f")
            if cell.get("t") == "s" and value:
                if not value.isdecimal() or int(value) >= len(shared):
                    raise Failed("corrupt")
                value = shared[int(value)]
            elif cell.get("t") == "inlineStr":
                value = "".join(n.text or "" for n in cell.iter() if _xlsx_local(n.tag) == "t")
            if formula is not None:
                value = f"={formula.text or '[shared]'} [cached: {value if value else 'unavailable'}]"
            if value:
                line = f"{addr} {value}"
                lines.append(line)
                length += len(line) + 1
                if length - 1 > opts["text_offset"] + READ_CHARS:
                    break
    emit_reading(limits, "\n".join(lines), sheet=sheet, sheets=names, sheet_count=len(tabs), cell_range=bounds,
                 formulas="Saved values only. Unavailable or stale caches require verification.")


def emit_image(im, **meta: Any) -> None:
    import base64
    import io
    from PIL import ImageOps

    im = ImageOps.exif_transpose(im)
    im.thumbnail((PREVIEW_EDGE, PREVIEW_EDGE))
    # Decode the first frame and remove metadata. Keep text sharp when lossless encoding fits.
    for fmt in ("PNG", "JPEG"):
        buf = io.BytesIO()
        if fmt == "JPEG":
            im.thumbnail((1280, 1280))
        im.convert("RGB").save(buf, fmt, quality=85)
        if buf.tell() <= 1500000:
            emit(event="reading", data=dict(method="image", width=im.width, height=im.height, **meta,
                                            image=dict(type="image", mimeType="image/" + fmt.lower(),
                                                       data=base64.b64encode(buf.getvalue()).decode("ascii"))))
            emit(event="end", limit=meta.get("limit"), pages_total=meta.get("pages_total"))
            return
    raise Failed("image_too_large")


def extract_xlsx(path: str, limits: dict, budget: Budget) -> None:
    try:
        z = zipfile.ZipFile(path)
        names = z.namelist()
    except (zipfile.BadZipFile, OSError) as e:
        raise Failed("corrupt", type(e).__name__) from e
    if "reading" in limits:
        return read_worksheet(z, limits)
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
    if "reading" in limits:
        if limits["reading"]["view"] == "image":
            return emit_image(im)
        return emit_reading(limits, ocr_image(im, limits), "ocr")
    text = budget.take(ocr_image(im, limits))
    if text:
        emit(event="segment", page=None, method="ocr", text=text)
    emit(event="end", limit="char_limit" if budget.hit else None, pages_total=None)


def _has_image(page) -> bool:  # noqa: ANN001
    import pypdfium2.raw as pdfium_c

    return any(o.type == pdfium_c.FPDF_PAGEOBJ_IMAGE for o in page.get_objects(max_depth=3))


def _render_pdf_page(page, limits: dict, *, preview: bool = False):
    # Render at most 200 dpi. Bound the bitmap before allocation, including for very wide previews.
    width, height = page.get_size()
    scale = min(200 / 72, (limits["max_render_pixels"] / max(1.0, width * height)) ** 0.5)
    if preview:
        scale = min(scale, PREVIEW_EDGE / max(1, width, height))
    return page.render(scale=scale).to_pil()


def _pdf_text(page) -> str:
    import pypdfium2 as pdfium

    try:
        with closing(page.get_textpage()) as text_page:
            return text_page.get_text_bounded() or ""
    except pdfium.PdfiumError:
        return ""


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
    requested = limits.get("reading", {}).get("page")
    if requested and requested > pages:
        raise Failed("page_out_of_range")
    for i in ([requested - 1] if requested else range(pages)):
        with closing(pdf[i]) as page:
            if requested:
                selection = dict(page=requested, pages_total=total, next_page=requested + 1 if requested < pages else None)
                if limits["reading"]["view"] == "image":
                    with _render_pdf_page(page, limits, preview=True) as im:
                        return emit_image(im, limit=limit, **selection)

            text, method = _pdf_text(page), "text"
            if len("".join(text.split())) < MIN_PAGE_TEXT and _has_image(page):
                if ocr_left > 0:
                    ocr_left -= 1
                    with _render_pdf_page(page, limits) as im:
                        ocr = ocr_image(im, limits)
                    if ocr.strip():
                        text, method = (text.strip() + "\n" + ocr) if text.strip() else ocr, "ocr"
                elif limit is None:
                    limit = "ocr_page_limit"
        if requested:
            return emit_reading(limits, text, method, limit=limit, **selection)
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
