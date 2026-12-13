"""Synthetic fixtures for content-index-e2e.mjs (no real data). Every text carries STAMP, so the
end-to-end test can search for it without matching anything else on a real deployment.

    CONVAULT_TEST_CJK_FONT=/path/NotoSansCJK-Regular.ttc python make-content-fixtures.py STAMP OUTDIR

Needs Pillow and fpdf2 (backend test dependencies).
"""

from __future__ import annotations

import io
import json
import os
import random
import sys
import zipfile
from pathlib import Path

from fpdf import FPDF
from PIL import Image, ImageDraw, ImageFilter, ImageFont

STAMP, OUT = sys.argv[1], Path(sys.argv[2])
FONT = os.environ["CONVAULT_TEST_CJK_FONT"]
OUT.mkdir(parents=True, exist_ok=True)
random.seed(STAMP)


def font(size):
    return ImageFont.truetype(FONT, size, index=2 if FONT.endswith(".ttc") else 0)


def render(lines, size=30, width=1240, pad=60, bg=255):
    im = Image.new("L", (width, pad * 2 + int(len(lines) * size * 1.8)), bg)
    d = ImageDraw.Draw(im)
    for i, line in enumerate(lines):
        d.text((pad, pad + i * size * 1.8), line, font=font(size), fill=0)
    return im


def text_pdf(pages):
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
    return bytes(pdf.output())


def scanned_pdf(pages):
    ims = [render(lines, size=34).rotate(-0.6, fillcolor=255).filter(ImageFilter.GaussianBlur(0.5)) for lines in pages]
    buf = io.BytesIO()
    ims[0].save(buf, "PDF", resolution=150, save_all=True, append_images=ims[1:])
    return buf.getvalue()


def save(im, fmt, **kw):
    buf = io.BytesIO()
    im.save(buf, fmt, **kw)
    return buf.getvalue()


def docx(paragraphs):
    w = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"'
    body = "".join(f"<w:p><w:r><w:t>{p}</w:t></w:r></w:p>" for p in paragraphs)
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as z:
        z.writestr("[Content_Types].xml", '<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
                   '<Default Extension="xml" ContentType="application/xml"/>'
                   '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>')
        z.writestr("_rels/.rels", '<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
                   '<Relationship Id="r1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>')
        z.writestr("word/document.xml", f'<?xml version="1.0" encoding="UTF-8"?><w:document {w}><w:body>{body}</w:body></w:document>')
    return buf.getvalue()


def photo(lines):
    im = render(lines, size=36, width=1100, bg=232).rotate(3, expand=True, fillcolor=200)
    im = im.filter(ImageFilter.GaussianBlur(1.0))
    px = im.load()
    for _ in range(im.size[0] * im.size[1] // 30):
        x, y = random.randrange(im.size[0]), random.randrange(im.size[1])
        px[x, y] = max(0, min(255, px[x, y] + random.randint(-50, 50)))
    return save(im.convert("RGB"), "JPEG", quality=70)


S = STAMP
files = {
    f"采购合同-{S}.pdf": text_pdf([[f"采购合同 {S}", "甲方：示例科技有限公司"],
                                  [f"第十二条 违约责任 {S}", "乙方每逾期一日按合同总价的千分之三支付违约金。"],
                                  ["第十三条 争议解决", "提交合同签订地人民法院诉讼解决。"]]),
    f"会议纪要-{S}.docx": docx([f"会议纪要 {S}", "确认第三季度预算调整为一百二十万元。", "Action: update the vendor list."]),
    f"扫描件-{S}.pdf": scanned_pdf([[f"关于采购服务器设备的请示 {S}"], [f"预算总额八十五万元 {S}", "妥否，请批示。"]]),
    f"截图-{S}.png": save(render([f"项目代号：青松 {S}", "Release checklist ready"], size=28, width=1000).convert("RGB"), "PNG"),
    f"照片-{S}.jpg": photo([f"报销申请单 {S}", "事由：上海展会差旅费用"]),
    f"white-{S}.webp": save(render([f"Invoice total USD 1,908.00 {S}"], size=26, width=900).convert("RGB"), "WEBP", quality=85),
    f"部署说明-{S}.md": f"# 部署说明 {S}\n\n运行 docker compose，然后检查**健康状态**。\n".encode(),
    f"旧系统导出-{S}.txt": f"供应商名单 {S}\r\n华东仓储有限公司 联系人王强".encode("gb18030"),
    f"归档-{S}.zip": b"PK\x05\x06" + b"\x00" * 18,
    # used later: a file added after indexing, and long scans for deletion / cancellation while processing
    f"新增材料-{S}.txt": f"索引之后新增的材料 {S} 第二批".encode(),
    f"长扫描-{S}.pdf": scanned_pdf([[f"处理中被删除的扫描件 {S} 第{i + 1}页"] for i in range(14)]),
    f"待取消-{S}.pdf": scanned_pdf([[f"会被取消的扫描件 {S} 第{i + 1}页"] for i in range(14)]),
}
for name, data in files.items():
    (OUT / name).write_bytes(data)
(OUT / "index.json").write_text(json.dumps(sorted(files), ensure_ascii=False))
print(f"{len(files)} fixtures in {OUT}")
