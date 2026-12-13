"""Synthetic documents and images with known text for the content-index tests (no real data).

OCR samples need a CJK font: CONVAULT_TEST_CJK_FONT (e.g. NotoSansCJK-Regular.ttc), otherwise the
tests that need one are skipped.
"""

from __future__ import annotations

import io
import os
import zipfile

import pytest

FONT = os.environ.get("CONVAULT_TEST_CJK_FONT", "")
needs_font = pytest.mark.skipif(not os.path.isfile(FONT), reason="set CONVAULT_TEST_CJK_FONT to a CJK font file")


def _font(size: int):
    from PIL import ImageFont

    return ImageFont.truetype(FONT, size, index=2 if FONT.endswith(".ttc") else 0)  # SC face of Noto CJK


def text_image(lines: list[str], size: int = 28, width: int = 1100):
    from PIL import Image, ImageDraw

    f = _font(size)
    im = Image.new("RGB", (width, 60 + int(len(lines) * size * 1.7)), "white")
    d = ImageDraw.Draw(im)
    for i, line in enumerate(lines):
        d.text((30, 30 + i * size * 1.7), line, font=f, fill="black")
    return im


def image_bytes(lines: list[str], fmt: str = "PNG", **kw) -> bytes:
    buf = io.BytesIO()
    text_image(lines, **kw).save(buf, fmt, **({"quality": 85} if fmt in ("JPEG", "WEBP") else {}))
    return buf.getvalue()


def text_pdf(pages: list[list[str]], password: str | None = None) -> bytes:
    """A PDF with a real text layer (fpdf2, embedded CJK font), one list of lines per page."""
    from fpdf import FPDF

    pdf = FPDF()
    if FONT.lower().endswith(".ttc"):
        # fpdf2 2.8.4 cannot select a collection face. Extract the same face used by Pillow.
        from tempfile import TemporaryDirectory
        from fontTools.ttLib import TTFont

        with TemporaryDirectory() as tmp, TTFont(FONT, fontNumber=2) as face:
            filename = os.path.join(tmp, "cjk.otf" if "CFF " in face else "cjk.ttf")
            face.save(filename)
            pdf.add_font("cjk", fname=filename)
    else:
        pdf.add_font("cjk", fname=FONT)
    pdf.set_font("cjk", size=12)
    for lines in pages:
        pdf.add_page()
        for line in lines:
            pdf.cell(0, 10, line, new_x="LMARGIN", new_y="NEXT")
    if password:
        pdf.set_encryption(owner_password=password + "-owner", user_password=password)
    return bytes(pdf.output())


def scanned_pdf(pages: list[list[str]]) -> bytes:
    """Image-only pages (no text layer), like a scanner produces."""
    ims = [text_image(lines, size=34, width=1240).convert("L") for lines in pages]
    buf = io.BytesIO()
    ims[0].save(buf, "PDF", resolution=150, save_all=True, append_images=ims[1:])
    return buf.getvalue()


def docx(paragraphs: list[str], table: list[list[str]] | None = None) -> bytes:
    w = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"'
    body = "".join(f"<w:p><w:r><w:t>{p}</w:t></w:r></w:p>" for p in paragraphs)
    if table:
        body += "<w:tbl>" + "".join(
            "<w:tr>" + "".join(f"<w:tc><w:p><w:r><w:t>{c}</w:t></w:r></w:p></w:tc>" for c in row) + "</w:tr>"
            for row in table) + "</w:tbl>"
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as z:
        z.writestr("[Content_Types].xml", '<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
                   '<Default Extension="xml" ContentType="application/xml"/>'
                   '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>')
        z.writestr("_rels/.rels", '<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
                   '<Relationship Id="r1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>')
        z.writestr("word/document.xml", f'<?xml version="1.0" encoding="UTF-8"?><w:document {w}><w:body>{body}</w:body></w:document>')
    return buf.getvalue()
