"""Inspect and rasterize one PDF page for the in-app viewer, in an isolated child process.

    python -E -s /path/to/pdf_render.py info /path/to/file
    python -E -s /path/to/pdf_render.py page /path/to/file PAGE_1_BASED DPI MAX_PIXELS  > webp bytes

The parent (services/attachments.py) runs this with a clean environment, CPU/memory limits, an empty
working directory and a wall-clock timeout. PDF JavaScript, forms and external links are never executed:
pypdfium2 only rasterizes the page bitmap, and only the re-encoded WebP bytes reach the browser.

Exit codes:
  0  JSON (info) or WebP bytes (page) on stdout
  2  corrupt or unreadable PDF (reason on stderr)
  3  password-protected PDF
  4  requested page out of range
"""

from __future__ import annotations

import io
import json
import sys


def main() -> int:
    mode = sys.argv[1]
    path = sys.argv[2]
    import pypdfium2 as pdfium

    try:
        pdf = pdfium.PdfDocument(path)
    except pdfium.PdfiumError as e:
        msg = str(e)
        if "password" in msg.lower():
            sys.stderr.write("encrypted")
            return 3
        sys.stderr.write(f"corrupt: {msg[:200]}")
        return 2
    except Exception as e:  # noqa: BLE001
        sys.stderr.write(f"corrupt: {type(e).__name__}: {str(e)[:200]}")
        return 2

    total = len(pdf)
    if total < 1:
        sys.stderr.write("empty PDF")
        return 2
    if mode == "info":
        sys.stdout.write(json.dumps({"page_count": total}))
        return 0

    page_num = int(sys.argv[3])
    dpi = int(sys.argv[4])
    max_pixels = int(sys.argv[5])
    if page_num < 1 or page_num > total:
        sys.stderr.write(f"page {page_num} out of range (1..{total})")
        return 4

    try:
        from PIL import Image

        Image.MAX_IMAGE_PIXELS = max_pixels * 2
        page = pdf[page_num - 1]
        w, h = page.get_size()
        scale = min(dpi / 72.0, (max_pixels / max(1.0, w * h)) ** 0.5)
        scale = max(0.2, min(scale, 4.0))
        im = page.render(scale=scale).to_pil()
        page.close()
        if im.mode not in ("RGB", "RGBA"):
            im = im.convert("RGB")
        buf = io.BytesIO()
        im.save(buf, "WEBP", quality=88)
        im.close()
        sys.stdout.buffer.write(buf.getvalue())
        return 0
    except Exception as e:  # noqa: BLE001
        sys.stderr.write(f"render failed: {type(e).__name__}: {str(e)[:200]}")
        return 2


if __name__ == "__main__":
    sys.exit(main())
