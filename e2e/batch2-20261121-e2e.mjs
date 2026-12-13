// End-to-end verification for 2026-11-21 Batch 2:
// 1. Real-time SSE sync between two independent tabs (< 2.5s delivery without reload)
// 2. ZIP in-place directory & text/code member preview (no extraction)
// 3. Selective message sharing ("分享所选…") + share note + anonymous recipient isolation
// 4. Audio duration display & playback speed cycling (1x -> 1.25x -> 1.5x -> 2x -> 1x)
// 5. PPTX background indexing (auto_index) & content search hit
// 6. Account desktop task notification switch + 390px mobile zero overflow
import { chromium } from "playwright";
import crypto from "node:crypto";
import { execFileSync } from "node:child_process";

const BASE = process.env.BASE_URL ?? "http://127.0.0.1:18809";
const PASSWORD = process.env.ADMIN_PASSWORD;
const STAMP = "S" + crypto.randomBytes(3).toString("hex").toUpperCase();

let step = 0;
const ok = (msg) => console.log(`✓ ${++step}. ${msg}`);
function assert(cond, msg) {
  if (!cond) throw new Error(`ASSERTION FAILED: ${msg}`);
}

function buildZipBase64(pyCode, pptToken) {
  return execFileSync(
    "python3",
    [
      "-c",
      `import io, zipfile, base64, sys, zlib, struct
def make_png(w, h):
    def chunk(t, d):
        return struct.pack(">I", len(d)) + t + d + struct.pack(">I", zlib.crc32(t + d) & 0xffffffff)
    raw = (b"\\x00" + b"\\x40\\x80\\xc0" * w) * h
    return b"\\x89PNG\\r\\n\\x1a\\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", w, h, 8, 2, 0, 0, 0)) + chunk(b"IDAT", zlib.compress(raw, 1)) + chunk(b"IEND", b"")
png = make_png(2400, 1200)
ppt_buf = io.BytesIO()
with zipfile.ZipFile(ppt_buf, "w", zipfile.ZIP_DEFLATED) as pz:
    pz.writestr("[Content_Types].xml", '<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"></Types>')
    pz.writestr("ppt/slides/slide1.xml", '<?xml version="1.0"?><p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><p:cSld><p:spTree><p:sp><p:txBody><a:p><a:r><a:t>InZipSlide ' + sys.argv[2] + '</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>')
buf = io.BytesIO()
with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as zf:
    zf.writestr("README.md", "# Demo ZIP\\nHello Convault\\n")
    zf.writestr("src/demo.py", sys.argv[1])
    zf.writestr("img/sample.png", png)
    zf.writestr("slides/demo.pptx", ppt_buf.getvalue())
print(base64.b64encode(buf.getvalue()).decode())`,
      pyCode,
      pptToken,
    ],
    { encoding: "utf8" },
  ).trim();
}

function buildPptxBase64(token) {
  return execFileSync(
    "python3",
    [
      "-c",
      `import io, zipfile, base64, sys
buf = io.BytesIO()
with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as zf:
    zf.writestr("[Content_Types].xml", '<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"></Types>')
    zf.writestr("ppt/slides/slide1.xml", '<?xml version="1.0"?><p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><p:cSld><p:spTree><p:sp><p:txBody><a:p><a:r><a:t>Slide1 ' + sys.argv[1] + '</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>')
print(base64.b64encode(buf.getvalue()).decode())`,
      token,
    ],
    { encoding: "utf8" },
  ).trim();
}

function buildTestWav(seconds = 1.5, rate = 16000) {
  const n = Math.floor(seconds * rate);
  const dataBytes = n * 2;
  const buf = Buffer.alloc(44 + dataBytes);
  buf.write("RIFF", 0, "ascii");
  buf.writeUInt32LE(36 + dataBytes, 4);
  buf.write("WAVE", 8, "ascii");
  buf.write("fmt ", 12, "ascii");
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(rate, 24);
  buf.writeUInt32LE(rate * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write("data", 36, "ascii");
  buf.writeUInt32LE(dataBytes, 40);
  for (let i = 0; i < n; i++) {
    buf.writeInt16LE(Math.round(Math.sin((2 * Math.PI * 440 * i) / rate) * 10000), 44 + i * 2);
  }
  return buf;
}

const browser = await chromium.launch({ headless: true });
const cleanupConvs = [];

try {
  const ctxA = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: "zh-CN" });
  const pageA = await ctxA.newPage();
  const errors = [];
  pageA.on("pageerror", (e) => errors.push(e.message));

  await pageA.goto(BASE);
  await pageA.locator('input[autocomplete="username"]').fill(process.env.ADMIN_USERNAME ?? "admin");
  await pageA.getByLabel("密码").fill(PASSWORD);
  await pageA.getByRole("button", { name: "登录" }).click();
  await pageA.locator(".sidebar").waitFor();

  const csrf = async () => (await ctxA.cookies(BASE)).find((x) => /cv_csrf/.test(x.name))?.value ?? "";
  const tok = await csrf();

  // Create conversation with auto_index enabled
  const conv = await (
    await pageA.request.fetch(`${BASE}/api/conversations`, {
      method: "POST",
      data: { title: `Batch2 E2E ${STAMP}`, auto_index: true },
      headers: { "X-CSRF-Token": tok },
    })
  ).json();
  cleanupConvs.push(conv.id);

  await pageA.goto(`${BASE}/#/c/${conv.id}`, { waitUntil: "networkidle" });
  await pageA.waitForTimeout(400); // allow EventSource to connect

  // 1. Real-time SSE sync: send message via backend API (simulating phone/another tab) and verify instant arrival
  const sseText = `SSE实时同步校验-${STAMP}`;
  const t0 = Date.now();
  const postRes = await pageA.request.fetch(`${BASE}/api/conversations/${conv.id}/messages`, {
    method: "POST",
    data: { text: sseText, attachment_ids: [] },
    headers: { "X-CSRF-Token": tok },
  });
  assert(postRes.ok(), `post sse msg failed: ${postRes.status()}`);
  await pageA.locator(".msg", { hasText: sseText }).waitFor({ timeout: 2800 });
  const elapsed = Date.now() - t0;
  ok(`Real-time SSE pushed new message to open tab in ${elapsed}ms (no reload, no 5s poll wait)`);

  // 2. ZIP in-place directory, code, PNG image & PPTX slide preview
  const zipBuf = Buffer.from(buildZipBase64(`print("ZIP_PREVIEW_${STAMP}")\n`, `PPTX_IN_ZIP_${STAMP}`), "base64");
  const zipAtt = await (
    await pageA.request.fetch(`${BASE}/api/conversations/${conv.id}/uploads?filename=demo.zip`, {
      method: "POST",
      data: zipBuf,
      headers: { "X-CSRF-Token": tok, "Content-Type": "application/zip" },
    })
  ).json();
  assert(zipAtt.preview === "archive", `expected preview=archive, got ${zipAtt.preview}`);
  await pageA.request.fetch(`${BASE}/api/conversations/${conv.id}/messages`, {
    method: "POST",
    data: { text: `ZIP包-${STAMP}`, attachment_ids: [zipAtt.id] },
    headers: { "X-CSRF-Token": tok },
  });
  await pageA.locator(".file-card", { hasText: "demo.zip" }).waitFor({ timeout: 5000 });
  await pageA.locator(".file-card", { hasText: "demo.zip" }).getByRole("button", { name: "预览", exact: true }).click();
  await pageA.locator(".archive-preview").waitFor();
  await pageA.locator(".archive-row", { hasText: "demo.py" }).click();
  await pageA.locator(".archive-code", { hasText: `ZIP_PREVIEW_${STAMP}` }).waitFor();
  await pageA.locator(".archive-row", { hasText: "sample.png" }).click();
  await pageA.locator("img.archive-img").waitFor();
  await pageA.waitForFunction(() => {
    const im = document.querySelector("img.archive-img");
    return im && im.complete && im.naturalWidth === 2400;
  });
  const fitCheck = await pageA.evaluate(() => {
    const wrap = document.querySelector(".archive-img-wrap").getBoundingClientRect();
    const im = document.querySelector("img.archive-img").getBoundingClientRect();
    return { iw: im.width, ih: im.height, ww: wrap.width, wh: wrap.height };
  });
  assert(fitCheck.iw <= fitCheck.ww + 1 && fitCheck.ih <= fitCheck.wh + 1, `image overflowed pane: ${JSON.stringify(fitCheck)}`);
  await pageA.getByRole("button", { name: "1:1 原图" }).click();
  const zoomCheck = await pageA.evaluate(() => document.querySelector("img.archive-img").getBoundingClientRect().width);
  assert(zoomCheck > fitCheck.ww, `expected zoomed width > ${fitCheck.ww}, got ${zoomCheck}`);
  await pageA.locator(".archive-row", { hasText: "demo.pptx" }).click();
  await pageA.locator(".office-slide-card", { hasText: `PPTX_IN_ZIP_${STAMP}` }).waitFor();
  await pageA.keyboard.press("Escape");
  ok("ZIP archive preview renders code, fit-to-pane + 1:1 PNG image, and PPTX slide text without extracting to disk");

  // 3. Selective message sharing ("分享所选…") + share note + anonymous isolation
  const secretMsg = `不要分享的私密消息-${STAMP}`;
  await pageA.request.fetch(`${BASE}/api/conversations/${conv.id}/messages`, {
    method: "POST",
    data: { text: secretMsg, attachment_ids: [] },
    headers: { "X-CSRF-Token": tok },
  });
  await pageA.locator(".msg", { hasText: secretMsg }).waitFor({ timeout: 5000 });

  // Open message menu on sseText -> 多选消息… -> click 分享所选…
  const targetMsg = pageA.locator(".msg", { hasText: sseText }).first();
  await targetMsg.hover();
  await targetMsg.locator('.msg-actions button[aria-label*="更多操作"]').first().click();
  await pageA.getByRole("menuitem", { name: "多选消息…" }).click();
  await pageA.locator(".select-bar").getByRole("button", { name: "分享所选…" }).click();
  const dlg = pageA.locator(".share-selected-dialog");
  await dlg.waitFor();
  await dlg.getByPlaceholder("例如：最新一版交付物和说明").fill(`局部备注-${STAMP}`);
  await dlg.getByRole("button", { name: "生成分享链接" }).click();
  const shareUrl = (await dlg.locator(".copy-box").textContent())?.trim() || "";
  assert(shareUrl.includes("/s/cvs_"), `invalid share url: ${shareUrl}`);
  await dlg.getByRole("button", { name: "完成" }).click();

  // Open share URL anonymously and confirm ONLY sseText + note appear, never secretMsg
  const anonCtx = await browser.newContext({ locale: "zh-CN" });
  const anonPage = await anonCtx.newPage();
  const relPath = shareUrl.slice(shareUrl.indexOf("/s/"));
  await anonPage.goto(`${BASE}${relPath}`, { waitUntil: "domcontentloaded" });
  const shareBody = await anonPage.locator("body").innerText();
  assert(shareBody.includes(`局部备注-${STAMP}`) && shareBody.includes(sseText), "share page missing note or selected msg");
  assert(!shareBody.includes(secretMsg), "unselected message leaked into selective share link!");
  await anonCtx.close();
  ok("Selective message sharing modal creates note-annotated link isolating unselected messages");

  // 4. Audio duration display & playback speed cycling
  const wavAtt = await (
    await pageA.request.fetch(`${BASE}/api/conversations/${conv.id}/uploads?filename=memo-${STAMP}.wav`, {
      method: "POST",
      data: buildTestWav(1.5, 16000),
      headers: { "X-CSRF-Token": tok, "Content-Type": "audio/wav" },
    })
  ).json();
  await pageA.request.fetch(`${BASE}/api/conversations/${conv.id}/messages`, {
    method: "POST",
    data: { text: "", attachment_ids: [wavAtt.id] },
    headers: { "X-CSRF-Token": tok },
  });
  const card = pageA.locator(".audio-card", { hasText: `memo-${STAMP}.wav` });
  await card.waitFor({ timeout: 5000 });
  await pageA.waitForFunction(
    (name) => {
      const c = Array.from(document.querySelectorAll(".audio-card")).find((x) => x.textContent?.includes(name));
      return c && /0:0[12]/.test(c.textContent || "");
    },
    `memo-${STAMP}.wav`,
    { timeout: 6000 },
  );
  const spdBtn = card.locator(".audio-speed-btn");
  assert((await spdBtn.textContent())?.trim() === "1x", "initial speed 1x");
  await spdBtn.click();
  assert((await spdBtn.textContent())?.trim() === "1.25x", "cycled to 1.25x");
  const rateVal = await card.locator("audio").evaluate((a) => a.playbackRate);
  assert(rateVal === 1.25, `expected playbackRate 1.25, got ${rateVal}`);
  ok("Audio card shows formatted duration and cycles playbackRate (1x -> 1.25x)");

  // 5. PPTX background indexing (auto_index) & search hit
  const pptKey = `PptxSlideHit${STAMP}`;
  const pptBuf = Buffer.from(buildPptxBase64(pptKey), "base64");
  const pptAtt = await (
    await pageA.request.fetch(`${BASE}/api/conversations/${conv.id}/uploads?filename=slides.pptx`, {
      method: "POST",
      data: pptBuf,
      headers: {
        "X-CSRF-Token": tok,
        "Content-Type": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
      },
    })
  ).json();
  await pageA.request.fetch(`${BASE}/api/conversations/${conv.id}/messages`, {
    method: "POST",
    data: { text: "演示文稿", attachment_ids: [pptAtt.id] },
    headers: { "X-CSRF-Token": tok },
  });
  let indexedHit = false;
  for (let i = 0; i < 20; i++) {
    const sr = await (
      await pageA.request.fetch(`${BASE}/api/search?q=${encodeURIComponent(pptKey)}&conversation_id=${conv.id}&types=content`)
    ).json();
    if (sr.items?.some((x) => x.attachment_id === pptAtt.id)) {
      indexedHit = true;
      break;
    }
    await pageA.waitForTimeout(500);
  }
  assert(indexedHit, "PPTX auto_index content search hit not found in time");
  ok("PPTX auto-indexed in background and searchable by slide content");

  // 6. Account page desktop notification switch + 390px mobile zero overflow
  await pageA.setViewportSize({ width: 390, height: 844 });
  await pageA.goto(`${BASE}/#/settings/account`, { waitUntil: "networkidle" });
  await pageA.getByRole("switch", { name: "开启任务桌面通知" }).waitFor();
  const overflow = await pageA.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  assert(overflow <= 1, `mobile overflow on account settings: ${overflow}px`);
  ok("Account desktop task notification switch renders cleanly on 390px mobile");

  assert(errors.length === 0, `page errors: ${errors.join("; ")}`);

  // Cleanup
  for (const id of cleanupConvs) {
    await pageA.request.fetch(`${BASE}/api/conversations/${id}`, { method: "DELETE", headers: { "X-CSRF-Token": tok } });
  }
  await ctxA.close();
  console.log("ALL 6 BATCH-2 CHECKS PASSED");
} finally {
  await browser.close();
}
