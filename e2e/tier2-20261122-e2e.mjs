// End-to-end verification for 2026-11-22 Batch 3:
// 1. Standalone HTML sandboxed static preview (sandbox="" iframe) + toggle to 原文
// 2. ZIP inner HTML/SVG sandboxed preview + in-memory page-by-page PDF preview (pages 1 -> 2)
// 3. Fenced code block in chat message with language tag and one-click Copy button
// 4. Live sidebar [草稿] badge + excerpt when switching away from a conversation with unsent draft
// 5. Settings -> System Status storage breakdown bar & top conversations (desktop + 390px mobile zero overflow)
import { chromium } from "playwright";
import crypto from "node:crypto";
import { execFileSync } from "node:child_process";

const BASE = process.env.BASE_URL ?? "http://127.0.0.1:18809";
const PASSWORD = process.env.ADMIN_PASSWORD;
const STAMP = "B" + crypto.randomBytes(3).toString("hex").toUpperCase();

let step = 0;
const ok = (msg) => console.log(`✓ ${++step}. ${msg}`);
function assert(cond, msg) {
  if (!cond) throw new Error(`ASSERTION FAILED: ${msg}`);
}

function buildZipBase64(stamp) {
  return execFileSync(
    "python3",
    [
      "-c",
      `import io, zipfile, base64, sys
stamp = sys.argv[1]
objs = [
    b"1 0 obj\\n<< /Type /Catalog /Pages 2 0 R >>\\nendobj\\n",
    b"2 0 obj\\n<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>\\nendobj\\n",
    b"3 0 obj\\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 240 160] >>\\nendobj\\n",
    b"4 0 obj\\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 240 160] >>\\nendobj\\n",
]
pdf = bytearray(b"%PDF-1.4\\n")
offs = [0]
for o in objs:
    offs.append(len(pdf)); pdf.extend(o)
xr = len(pdf)
pdf.extend(f"xref\\n0 {len(offs)}\\n0000000000 65535 f \\n".encode())
for off in offs[1:]:
    pdf.extend(f"{off:010d} 00000 n \\n".encode())
pdf.extend(f"trailer\\n<< /Size {len(offs)} /Root 1 0 R >>\\nstartxref\\n{xr}\\n%%EOF\\n".encode())

buf = io.BytesIO()
with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as zf:
    zf.writestr("deliver/index.html", f"<!doctype html><html><body><h1>Proto-{stamp}</h1><script>window.__xss=1</script></body></html>")
    zf.writestr("deliver/arch.svg", f'<svg xmlns="http://www.w3.org/2000/svg" width="120" height="60"><rect width="120" height="60" fill="#2563eb"/><text x="10" y="35" fill="#fff">{stamp}</text></svg>')
    zf.writestr("deliver/manual.pdf", bytes(pdf))
print(base64.b64encode(buf.getvalue()).decode())`,
      stamp,
    ],
    { encoding: "utf8" },
  ).trim();
}

const browser = await chromium.launch({ headless: true });
const cleanup = [];

try {
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: "zh-CN" });
  await ctx.grantPermissions(["clipboard-read", "clipboard-write"], { origin: BASE });
  const page = await ctx.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));

  await page.goto(BASE, { waitUntil: "networkidle" });
  await page.locator('input[autocomplete="username"]').fill(process.env.ADMIN_USERNAME ?? "admin");
  await page.getByLabel("密码").fill(PASSWORD);
  await page.getByRole("button", { name: "登录" }).click();
  await page.locator(".sidebar").waitFor();

  const tok = (await ctx.cookies(BASE)).find((x) => x.name === "__Host-cv_csrf" || x.name === "cv_csrf")?.value ?? "";

  const conv1 = await (
    await page.request.fetch(`${BASE}/api/conversations`, {
      method: "POST",
      data: { title: `Batch3验收-${STAMP}` },
      headers: { "X-CSRF-Token": tok },
    })
  ).json();
  const conv2 = await (
    await page.request.fetch(`${BASE}/api/conversations`, {
      method: "POST",
      data: { title: `草稿切换对照-${STAMP}` },
      headers: { "X-CSRF-Token": tok },
    })
  ).json();
  cleanup.push(conv1.id, conv2.id);

  const htmlAtt = await (
    await page.request.fetch(`${BASE}/api/conversations/${conv1.id}/uploads?filename=proto-${STAMP}.html`, {
      method: "POST",
      data: Buffer.from(`<!doctype html><html><body><h1>StandaloneHTML-${STAMP}</h1></body></html>`),
      headers: { "X-CSRF-Token": tok, "Content-Type": "text/html" },
    })
  ).json();

  const zipAtt = await (
    await page.request.fetch(`${BASE}/api/conversations/${conv1.id}/uploads?filename=deliver-${STAMP}.zip`, {
      method: "POST",
      data: Buffer.from(buildZipBase64(STAMP), "base64"),
      headers: { "X-CSRF-Token": tok, "Content-Type": "application/zip" },
    })
  ).json();

  const codeMsg = `看参考文档（https://example.com/docs?ref=${STAMP}），以及这段命令：\n\`\`\`python\nprint("CODE_${STAMP}")\n# https://inside-code.example/raw\n\`\`\`\n执行即可。`;
  await page.request.fetch(`${BASE}/api/conversations/${conv1.id}/messages`, {
    method: "POST",
    data: { text: codeMsg, attachment_ids: [htmlAtt.id, zipAtt.id] },
    headers: { "X-CSRF-Token": tok },
  });

  await page.goto(`${BASE}/#/c/${conv1.id}`, { waitUntil: "networkidle" });

  // 1. Auto-linkified URL (trims Chinese punctuation, leaves code-block URL untouched) + fenced code block copy
  const msgLink = page.locator("a.msg-link").first();
  await msgLink.waitFor();
  assert((await msgLink.getAttribute("href")) === `https://example.com/docs?ref=${STAMP}`, `unexpected link href: ${await msgLink.getAttribute("href")}`);
  assert((await msgLink.getAttribute("target")) === "_blank", "msg-link must open in new tab");
  assert((await page.locator(".msg-code-block a").count()) === 0, "URL inside fenced code block must not be linkified");

  const codeBlock = page.locator(".msg-code-block").first();
  await codeBlock.waitFor();
  assert((await codeBlock.locator(".msg-code-lang").textContent())?.trim() === "python", "code lang mismatch");
  await codeBlock.locator(".msg-code-copy").click();
  await codeBlock.locator(".msg-code-copy", { hasText: "已复制" }).waitFor();
  const clip = await page.evaluate(() => navigator.clipboard.readText());
  assert(clip === `print("CODE_${STAMP}")\n# https://inside-code.example/raw`, `clipboard mismatch: ${clip}`);
  ok("Message URLs auto-linkify cleanly (trimming CJK punctuation, skipping code blocks) and code blocks copy cleanly");

  // 2. Standalone HTML sandboxed static preview + toggle to 原文
  await page.locator(".file-card", { hasText: `proto-${STAMP}.html` }).getByRole("button", { name: "预览", exact: true }).click();
  const iframe = page.locator("iframe.sandbox-frame");
  await iframe.waitFor();
  assert((await iframe.getAttribute("sandbox")) === "", "HTML preview iframe must have strict empty sandbox attribute");
  await page.getByRole("button", { name: "原文" }).click();
  await page.locator(".text-preview-scroll ol", { hasText: `StandaloneHTML-${STAMP}` }).waitFor();
  await page.keyboard.press("Escape");
  ok("Standalone HTML renders in strict sandbox=\"\" iframe and toggles cleanly to source");

  // 3. ZIP inner HTML + SVG sandboxed preview + in-memory page-by-page PDF preview
  await page.locator(".file-card", { hasText: `deliver-${STAMP}.zip` }).getByRole("button", { name: "预览", exact: true }).click();
  await page.locator(".archive-preview").waitFor();
  await page.locator(".archive-row", { hasText: "index.html" }).click();
  await page.locator(".archive-pane iframe.sandbox-frame").waitFor();
  assert((await page.locator(".archive-pane iframe.sandbox-frame").getAttribute("sandbox")) === "", "ZIP HTML iframe must have strict sandbox");
  await page.locator(".archive-row", { hasText: "arch.svg" }).click();
  await page.locator(".archive-pane .sandbox-wrap.svg-bg iframe.sandbox-frame").waitFor();
  await page.locator(".archive-row", { hasText: "manual.pdf" }).click();
  await page.locator(".archive-pdf-pager", { hasText: "1 / 2" }).waitFor();
  await page.waitForFunction(() => {
    const im = document.querySelector(".archive-pane img.archive-img");
    return im && im.complete && im.naturalWidth > 0;
  });
  await page.locator(".archive-pdf-pager").getByRole("button", { name: "下一页" }).click();
  await page.locator(".archive-pdf-pager", { hasText: "2 / 2" }).waitFor();
  await page.keyboard.press("Escape");
  ok("ZIP preview renders HTML & SVG in strict sandbox and steps through in-memory PDF pages (1/2 -> 2/2)");

  // 4. Live sidebar [草稿] badge + excerpt
  const draftText = `未发出的重要指令-${STAMP}`;
  await page.getByLabel("消息内容").fill(draftText);
  await page.goto(`${BASE}/#/c/${conv2.id}`, { waitUntil: "networkidle" });
  const conv1Row = page.locator(".conv-item", { hasText: `Batch3验收-${STAMP}` });
  await conv1Row.locator(".conv-draft", { hasText: "[草稿]" }).waitFor();
  assert((await conv1Row.locator(".conv-sub").textContent())?.includes(draftText), "sidebar missing draft excerpt");
  ok("Sidebar shows live [草稿] badge and unsent draft excerpt after switching conversations");

  // 5. Settings -> System Status storage breakdown (desktop + 390px mobile zero overflow)
  await page.goto(`${BASE}/#/settings/status`, { waitUntil: "networkidle" });
  await page.locator(".storage-breakdown .storage-bar").waitFor();
  await page.locator(".storage-top-list .storage-top-row").first().waitFor();
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForTimeout(250);
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  assert(overflow <= 1, `mobile overflow on storage breakdown: ${overflow}px`);
  ok("Settings -> Status renders storage breakdown bar & top conversations cleanly on desktop and 390px mobile");

  assert(errors.length === 0, `page errors: ${errors.join("; ")}`);

  for (const id of cleanup) {
    await page.request.fetch(`${BASE}/api/conversations/${id}`, { method: "DELETE", headers: { "X-CSRF-Token": tok } });
  }
  await ctx.close();
  console.log("ALL 5 BATCH-3 CHECKS PASSED");
} finally {
  await browser.close();
}
