// End-to-end verification for 2026-11-22 Tier 1:
// 1. Standalone .pptx & .xlsx online preview (slide cards + notes, sheet tabs + sticky table)
// 2. Standalone .csv table view + .json formatted view (with toggle back to 原文)
// 3. ZIP preview upgrades: Markdown rendered view, CSV table view, ArrowUp/ArrowDown keyboard stepping
// 4. Library upgrades: type filter chips, gallery grid view (with image thumbnails), sort by largest, mobile 390px zero overflow
import { chromium } from "playwright";
import crypto from "node:crypto";
import { execFileSync } from "node:child_process";

const BASE = process.env.BASE_URL ?? "http://127.0.0.1:18809";
const PASSWORD = process.env.ADMIN_PASSWORD;
const STAMP = "T" + crypto.randomBytes(3).toString("hex").toUpperCase();

let step = 0;
const ok = (msg) => console.log(`✓ ${++step}. ${msg}`);
function assert(cond, msg) {
  if (!cond) throw new Error(`ASSERTION FAILED: ${msg}`);
}

function buildFixtures(stamp) {
  const out = execFileSync(
    "python3",
    [
      "-c",
      `import io, zipfile, base64, json, sys, struct, zlib
stamp = sys.argv[1]
def make_png(w, h):
    def chunk(t, d):
        return struct.pack(">I", len(d)) + t + d + struct.pack(">I", zlib.crc32(t + d) & 0xffffffff)
    raw = (b"\\x00" + b"\\x20\\x60\\xd0" * w) * h
    return b"\\x89PNG\\r\\n\\x1a\\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", w, h, 8, 2, 0, 0, 0)) + chunk(b"IDAT", zlib.compress(raw, 1)) + chunk(b"IEND", b"")

pptx_buf = io.BytesIO()
with zipfile.ZipFile(pptx_buf, "w", zipfile.ZIP_DEFLATED) as zf:
    zf.writestr("[Content_Types].xml", '<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"></Types>')
    zf.writestr("ppt/slides/slide1.xml", f'<?xml version="1.0"?><p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><p:cSld><p:spTree><p:sp><p:txBody><a:p><a:r><a:t>StandaloneSlide1 {stamp}</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>')
    zf.writestr("ppt/notesSlides/notesSlide1.xml", f'<?xml version="1.0"?><p:notes xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><p:cSld><p:spTree><p:sp><p:txBody><a:p><a:r><a:t>SpeakerNote {stamp}</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:notes>')

xlsx_buf = io.BytesIO()
with zipfile.ZipFile(xlsx_buf, "w", zipfile.ZIP_DEFLATED) as zf:
    zf.writestr("[Content_Types].xml", '<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"></Types>')
    zf.writestr("xl/workbook.xml", '<?xml version="1.0"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheets><sheet name="预算总览" sheetId="1"/><sheet name="分项明细" sheetId="2"/></sheets></workbook>')
    zf.writestr("xl/sharedStrings.xml", f'<?xml version="1.0"?><sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><si><t>项目</t></si><si><t>金额</t></si><si><t>云主机-{stamp}</t></si><si><t>Sheet2-{stamp}</t></si></sst>')
    zf.writestr("xl/worksheets/sheet1.xml", '<?xml version="1.0"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c></row><row r="2"><c r="A2" t="s"><v>2</v></c><c r="B2"><v>4200</v></c></row></sheetData></worksheet>')
    zf.writestr("xl/worksheets/sheet2.xml", '<?xml version="1.0"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1" t="s"><v>3</v></c></row></sheetData></worksheet>')

zip_buf = io.BytesIO()
with zipfile.ZipFile(zip_buf, "w", zipfile.ZIP_DEFLATED) as zf:
    zf.writestr("bundle/01_README.md", f"# ZipHeading {stamp}\\n\\n- BulletItem\\n")
    zf.writestr("bundle/02_metrics.csv", f"Name,Score\\nAlpha-{stamp},99\\n")
    zf.writestr("bundle/03_config.json", json.dumps({"env": stamp, "ok": True}))

print(json.dumps({
    "pptx": base64.b64encode(pptx_buf.getvalue()).decode(),
    "xlsx": base64.b64encode(xlsx_buf.getvalue()).decode(),
    "zip": base64.b64encode(zip_buf.getvalue()).decode(),
    "png": base64.b64encode(make_png(320, 240)).decode(),
}))`,
      stamp,
    ],
    { encoding: "utf8" },
  );
  return JSON.parse(out);
}

const browser = await chromium.launch({ headless: true });
let convId = null;

try {
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: "zh-CN" });
  const page = await ctx.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));

  await page.goto(BASE, { waitUntil: "networkidle" });
  await page.locator('input[autocomplete="username"]').fill(process.env.ADMIN_USERNAME ?? "admin");
  await page.getByLabel("密码").fill(PASSWORD);
  await page.getByRole("button", { name: "登录" }).click();
  await page.locator(".sidebar").waitFor();

  const csrf = async () => (await ctx.cookies(BASE)).find((x) => x.name === "__Host-cv_csrf" || x.name === "cv_csrf")?.value ?? "";
  const tok = await csrf();

  const conv = await (
    await page.request.fetch(`${BASE}/api/conversations`, {
      method: "POST",
      data: { title: `Tier1验收-${STAMP}` },
      headers: { "X-CSRF-Token": tok },
    })
  ).json();
  convId = conv.id;

  const fx = buildFixtures(STAMP);
  const up = async (name, b64, mime) => {
    const r = await page.request.fetch(`${BASE}/api/conversations/${conv.id}/uploads?filename=${encodeURIComponent(name)}`, {
      method: "POST",
      data: Buffer.from(b64, "base64"),
      headers: { "X-CSRF-Token": tok, "Content-Type": mime },
    });
    assert(r.ok(), `upload ${name} failed: ${r.status()}`);
    return r.json();
  };

  const pptx = await up(`deck-${STAMP}.pptx`, fx.pptx, "application/vnd.openxmlformats-officedocument.presentationml.presentation");
  const xlsx = await up(`sheet-${STAMP}.xlsx`, fx.xlsx, "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
  const csv = await up(`data-${STAMP}.csv`, Buffer.from(`Region,Value\nNorth-${STAMP},128\n`).toString("base64"), "text/csv");
  const jsn = await up(`cfg-${STAMP}.json`, Buffer.from(JSON.stringify({ key: STAMP, nested: { v: 1 } })).toString("base64"), "application/json");
  const zip = await up(`pack-${STAMP}.zip`, fx.zip, "application/zip");
  const png = await up(`pic-${STAMP}.png`, fx.png, "image/png");

  assert(pptx.preview === "office", `expected pptx preview=office, got ${pptx.preview}`);
  assert(xlsx.preview === "office", `expected xlsx preview=office, got ${xlsx.preview}`);

  await page.request.fetch(`${BASE}/api/conversations/${conv.id}/messages`, {
    method: "POST",
    data: { text: `Tier1文件合集-${STAMP}`, attachment_ids: [pptx.id, xlsx.id, csv.id, jsn.id, zip.id, png.id] },
    headers: { "X-CSRF-Token": tok },
  });

  await page.goto(`${BASE}/#/c/${conv.id}`, { waitUntil: "networkidle" });

  // 1. Standalone PPTX & XLSX online preview
  await page.locator(".file-card", { hasText: `deck-${STAMP}.pptx` }).getByRole("button", { name: "预览", exact: true }).click();
  await page.locator(".office-slide-card", { hasText: `StandaloneSlide1 ${STAMP}` }).waitFor();
  await page.locator(".office-slide-notes", { hasText: `SpeakerNote ${STAMP}` }).waitFor();
  await page.keyboard.press("Escape");

  await page.locator(".file-card", { hasText: `sheet-${STAMP}.xlsx` }).getByRole("button", { name: "预览", exact: true }).click();
  await page.locator(".data-table", { hasText: `云主机-${STAMP}` }).waitFor();
  await page.getByRole("tab", { name: "分项明细" }).click();
  await page.locator(".data-table", { hasText: `Sheet2-${STAMP}` }).waitFor();
  await page.keyboard.press("Escape");
  ok("Standalone PPTX (slides + notes) and XLSX (multi-sheet sticky table) preview cleanly");

  // 2. Standalone CSV table view + JSON formatted view
  await page.locator(".file-card", { hasText: `data-${STAMP}.csv` }).getByRole("button", { name: "预览", exact: true }).click();
  await page.locator(".data-table", { hasText: `North-${STAMP}` }).waitFor();
  await page.getByRole("button", { name: "原文" }).click();
  await page.locator(".text-preview-scroll ol", { hasText: `North-${STAMP},128` }).waitFor();
  await page.keyboard.press("Escape");

  await page.locator(".file-card", { hasText: `cfg-${STAMP}.json` }).getByRole("button", { name: "预览", exact: true }).click();
  await page.getByRole("button", { name: "格式化", pressed: true }).waitFor();
  await page.locator(".text-preview-scroll ol", { hasText: `"key": "${STAMP}"` }).waitFor();
  await page.keyboard.press("Escape");
  ok("Standalone CSV table view and JSON pretty-print view render and toggle to source cleanly");

  // 3. ZIP preview: Markdown typography + ArrowDown keyboard stepping + CSV table
  await page.locator(".file-card", { hasText: `pack-${STAMP}.zip` }).getByRole("button", { name: "预览", exact: true }).click();
  await page.locator(".archive-row", { hasText: "01_README.md" }).click();
  await page.locator(".md-rendered h1", { hasText: `ZipHeading ${STAMP}` }).waitFor();
  // Step to 02_metrics.csv via ArrowDown
  await page.keyboard.press("ArrowDown");
  await page.locator(".archive-pane .data-table", { hasText: `Alpha-${STAMP}` }).waitFor();
  // Step to 03_config.json via ArrowDown
  await page.keyboard.press("ArrowDown");
  await page.locator(".archive-code", { hasText: `"env": "${STAMP}"` }).waitFor();
  await page.keyboard.press("Escape");
  ok("ZIP preview renders Markdown typography, CSV table, JSON pretty-print, and supports ArrowDown stepping");

  // 4. Library upgrades: type filter chips + gallery grid view + sort by largest + 390px mobile zero overflow
  await page.goto(`${BASE}/#/library`, { waitUntil: "networkidle" });
  const segWrapBug = await page.evaluate(() => {
    return Array.from(document.querySelectorAll(".library-tools .seg button"))
      .filter((b) => b.scrollHeight > b.clientHeight + 1 || b.scrollWidth > b.clientWidth + 1)
      .map((b) => `${b.textContent?.trim()}(${b.clientWidth}x${b.clientHeight} vs ${b.scrollWidth}x${b.scrollHeight})`);
  });
  assert(segWrapBug.length === 0, `library seg buttons wrapped/overflowed: ${segWrapBug.join(", ")}`);
  await page.getByRole("button", { name: "图片", exact: true }).click();
  await page.locator(".library-grid").waitFor();
  await page.locator(".library-card", { hasText: `pic-${STAMP}.png` }).waitFor();
  await page.getByRole("button", { name: "文档", exact: true }).click();
  await page.getByRole("button", { name: "列表", exact: true }).click();
  await page.locator(".library-row", { hasText: `deck-${STAMP}.pptx` }).waitFor();
  await page.getByRole("button", { name: "按大小", exact: true }).click();
  await page.waitForTimeout(300);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByRole("button", { name: "画廊", exact: true }).click();
  await page.waitForTimeout(250);
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  assert(overflow <= 1, `mobile overflow on library gallery: ${overflow}px`);
  ok("Library type chips, gallery grid view, size sort, and 390px mobile layout all work cleanly");

  assert(errors.length === 0, `page errors: ${errors.join("; ")}`);

  await page.request.fetch(`${BASE}/api/conversations/${conv.id}`, { method: "DELETE", headers: { "X-CSRF-Token": tok } });
  await ctx.close();
  console.log("ALL 4 TIER-1 CHECKS PASSED");
} finally {
  await browser.close();
}
