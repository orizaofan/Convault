"""Rasterize one uploaded SVG for a preview, as a separate, resource-limited process.

    python -E -s /path/to/svg_render.py MAX_SIDE  < svg bytes  > png bytes

The parent (services/attachments.py) starts it with a clean environment, CPU/memory/file-size limits,
a deadline and an empty working directory. It imports nothing from the application.

The uploaded markup is never shown in the browser: only the PNG produced here (re-encoded by the
parent) is. resvg executes no scripts and fetches nothing over the network, but it does read local
image files referenced by path, so before rendering every reference is reduced to an allow-list:
fragment links ("#id") and inline raster images (data:image/png|jpeg|gif|webp). Everything else
(external or local hrefs, nested SVG, url() to anything but a fragment, @import, script,
foreignObject, event handlers) is removed. Documents declaring XML entities are refused.
The output size is fixed here (longest side MAX_SIDE), never taken from the document.

Exit status 0 with PNG on stdout, or 2 with a short reason on stderr.
"""

from __future__ import annotations

import re
import sys
from xml.etree import ElementTree as ET

SVG_NS = "http://www.w3.org/2000/svg"
DROP = {"script", "foreignObject", "iframe", "object", "embed", "audio", "video", "canvas"}
SAFE_HREF = re.compile(r"^\s*(#|data:image/(png|jpeg|gif|webp)[;,])", re.I)
URL_REF = re.compile(r"url\(\s*(['\"]?)(.*?)\1\s*\)", re.I | re.S)
NUM = re.compile(r"^\s*([0-9]*\.?[0-9]+)")


ET.register_namespace("", SVG_NS)
ET.register_namespace("xlink", "http://www.w3.org/1999/xlink")


class Refused(Exception):
    pass


def local(name: str) -> str:
    return name.rsplit("}", 1)[-1]


def css_is_safe(text: str) -> bool:
    if "@import" in text.lower():
        return False
    return all(m.group(2).strip().startswith("#") for m in URL_REF.finditer(text))


def sanitize(data: bytes) -> tuple[bytes, float | None]:
    """The cleaned document and its width/height ratio (None if unknown)."""
    head = data[:4096].lower()
    if b"<!entity" in data.lower() or (b"<!doctype" in head and b"[" in head.split(b"<!doctype", 1)[1][:2048]):
        raise Refused("XML entity declarations are not supported")
    try:
        root = ET.fromstring(data)
    except ET.ParseError as e:
        raise Refused(f"not well-formed XML: {e}") from None
    if root.tag != f"{{{SVG_NS}}}svg":
        raise Refused("not an SVG document")
    parents = {c: p for p in root.iter() for c in p}
    for el in list(root.iter()):
        name = local(el.tag)
        if name in DROP or (name == "style" and not css_is_safe(el.text or "")):
            parent = parents.get(el)
            if parent is not None:
                parent.remove(el)
            continue
        for attr in list(el.attrib):
            value = el.attrib[attr]
            lname = local(attr)
            if lname.lower().startswith("on"):
                del el.attrib[attr]
            elif lname == "href" and not SAFE_HREF.match(value):
                del el.attrib[attr]
            elif "url(" in value.lower() and not css_is_safe(value):
                del el.attrib[attr]
    ratio = None
    vb = (root.get("viewBox") or "").replace(",", " ").split()
    if len(vb) == 4:
        try:
            w, h = float(vb[2]), float(vb[3])
            ratio = w / h if w > 0 and h > 0 else None
        except ValueError:
            ratio = None
    if ratio is None:
        w, h = NUM.match(root.get("width") or ""), NUM.match(root.get("height") or "")
        if w and h and float(w.group(1)) > 0 and float(h.group(1)) > 0:
            ratio = float(w.group(1)) / float(h.group(1))
    return ET.tostring(root), ratio


def main() -> int:
    max_side = int(sys.argv[1])
    data = sys.stdin.buffer.read()
    try:
        clean, ratio = sanitize(data)
        import resvg_py

        ratio = min(max(ratio or 1.0, 1 / 20), 20)  # extreme shapes are clamped, not trusted
        width = max_side if ratio >= 1 else max(1, int(max_side * ratio))
        png = bytes(resvg_py.svg_to_bytes(svg_string=clean.decode("utf-8"), width=width, resources_dir=None))
    except Refused as e:
        sys.stderr.write(str(e)[:300])
        return 2
    except Exception as e:  # noqa: BLE001 — any renderer failure is reported, the original stays downloadable
        sys.stderr.write(f"render failed: {type(e).__name__}: {str(e)[:200]}")
        return 2
    sys.stdout.buffer.write(png)
    return 0


if __name__ == "__main__":
    sys.exit(main())
