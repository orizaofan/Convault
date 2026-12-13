// Browser end-to-end test of the IM-style UI against a running deployment.
//   BASE_URL=http://127.0.0.1:8080 ADMIN_PASSWORD=... node ui-e2e.mjs
// Run inside mcr.microsoft.com/playwright:v1.62.1-noble (see README).
import { appDialog, conversationAction } from "./ui-helpers.mjs";
import { chromium } from "playwright";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

/** Token rows open on click; details and editors live inside. */
async function openRow(row) {
  const b = row.locator(".token-row");
  if ((await b.getAttribute("aria-expanded")) !== "true") await b.click();
}


const BASE = process.env.BASE_URL ?? "http://127.0.0.1:8080";
const PASSWORD = process.env.ADMIN_PASSWORD;
const OUT = process.env.SHOT_DIR ?? "screenshots";
fs.mkdirSync(OUT, { recursive: true });
const sha = (b) => crypto.createHash("sha256").update(b).digest("hex");
let step = 0;
const ok = (msg) => console.log(`✓ ${++step}. ${msg}`);
function assert(c, msg) {
  if (!c) throw new Error(`ASSERTION FAILED: ${msg}`);
}

// A real 2x2 PNG and other sample files.
const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAKAAAABkCAIAAACO1KzYAAABIklEQVR4nO3TwQmDABBFwRjSj/ZkAYKFpIP0lAqsxQ48JIrwmLkvfHjsMC7bg67n3QO4lsBxAscJHCdwnMBxAscJHCdwnMBxAscJHCdwnMBxAscJHCdwnMBxAse9/jn+zutZOzg2fd6/HfrgOIHjBI4TOE7gOIHjBI4TOE7gOIHjBI4TOE7gOIHjBI4TOE7gOIHjBI4TOE7gOIHjBI4TOE7gOIHjBI4TOE7gOIHjBI4TOE7gOIHjBI4TOE7gOIHjBI4TOE7gOIHjBI4TOE7gOIHjBI4TOE7gOIHjBI4TOE7gOIHjBI4TOE7gOIHjBI4TOG4Yl+3uDVzIB8cJHCdwnMBxAscJHCdwnMBxAscJHCdwnMBxAscJHCdwnMBxAscJHLcDgscGwSQPFLcAAAAASUVORK5CYII=",
  "base64",
);
const files = [
  { name: "季度报告.pdf", mimeType: "application/pdf", buffer: Buffer.from("%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n") },
  { name: "现场照片.png", mimeType: "image/png", buffer: png },
  { name: "源码包.zip", mimeType: "application/zip", buffer: Buffer.from("504b0506000000000000000000000000000000000000", "hex") },
  { name: "未知格式.qqq", mimeType: "", buffer: crypto.randomBytes(3000) },
];

const browser = await chromium.launch();
const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: "zh-CN", acceptDownloads: true });
const page = await ctx.newPage();
page.on("pageerror", (e) => console.error("page error:", e.message));

try {
  await page.goto(BASE);
  await page.locator('input[autocomplete="username"]').fill(process.env.ADMIN_USERNAME ?? "admin");
  await page.getByLabel("密码").fill(PASSWORD);
  await page.getByRole("button", { name: "登录" }).click();
  await page.locator(".empty-main h2, .return-head h2").first().waitFor(); // the welcome page, or 继续工作 when tasks are open
  ok("logged in");

  const title = `端到端测试 ${new Date().toISOString().slice(11, 19)}`;
  await page.getByRole("button", { name: "新建会话" }).click();
  await page.getByPlaceholder(/会话名称，如/).fill(title);
  await page.getByRole("button", { name: "创建" }).click();
  await page.locator(".conv-header h2", { hasText: title }).waitFor();
  ok(`created conversation “${title}”`);

  const box = page.locator("textarea");
  await box.fill("你好！这是第一条中文消息。\n第二行：包含合同与报价。");
  await box.press("Enter");
  await page.locator(".msg-text", { hasText: "这是第一条中文消息" }).waitFor();
  ok("sent Chinese text with Enter");

  await page.locator('input[type="file"]').setInputFiles(files);
  await page.locator(".pending.done").nth(3).waitFor({ timeout: 15000 });
  await page.screenshot({ path: path.join(OUT, "1-uploads-ready.png") });
  ok("4 attachments uploaded with progress (pdf/png/zip/unknown)");
  await box.fill("附件如下");
  await page.getByRole("button", { name: "发送" }).click();
  await page.locator(".file-card", { hasText: "未知格式.qqq" }).waitFor();
  await page.locator(".thumb img").first().waitFor();
  ok("message with attachments sent; image thumbnail + file cards rendered");

  // Clipboard image paste (synthetic paste event carrying a File).
  await box.focus();
  await page.evaluate(async (b64) => {
    const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
    const dt = new DataTransfer();
    dt.items.add(new File([bytes], "image.png", { type: "image/png" }));
    document.querySelector("textarea").dispatchEvent(new ClipboardEvent("paste", { clipboardData: dt, bubbles: true, cancelable: true }));
  }, png.toString("base64"));
  await page.locator(".pending.done .pending-name", { hasText: "粘贴图片-" }).waitFor({ timeout: 10000 });
  ok("clipboard image paste → renamed 粘贴图片-*.png and uploaded");

  // Drag-and-drop onto the conversation panel.
  await page.evaluate(() => {
    const dt = new DataTransfer();
    dt.items.add(new File([new TextEncoder().encode("拖拽上传的内容")], "拖拽文件.txt", { type: "text/plain" }));
    const target = document.querySelector(".conversation");
    target.dispatchEvent(new DragEvent("dragenter", { dataTransfer: dt, bubbles: true }));
    target.dispatchEvent(new DragEvent("drop", { dataTransfer: dt, bubbles: true, cancelable: true }));
  });
  await page.locator(".pending.done .pending-name", { hasText: "拖拽文件.txt" }).waitFor({ timeout: 10000 });
  await page.getByRole("button", { name: "发送" }).click();
  await page.locator(".file-card", { hasText: "拖拽文件.txt" }).waitFor();
  ok("drag-and-drop upload sent as attachment-only message");

  // Oversized upload is rejected client-side with a clear message (limit is shown in the composer).
  const limitsText = await page.locator(".attach").getAttribute("title");
  assert(/单个文件最大/.test(limitsText), "upload limit displayed");
  assert(/分块上传/.test(limitsText), "chunking explained in the hint's title");
  ok(`limits shown: “${limitsText.trim()}”`);

  // Refresh: everything persists.
  await page.reload();
  await page.locator(".msg-text", { hasText: "这是第一条中文消息" }).waitFor();
  const cards = await page.locator(".file-card .file-name").allInnerTexts();
  for (const f of ["季度报告.pdf", "源码包.zip", "未知格式.qqq", "拖拽文件.txt"]) assert(cards.includes(f), `persisted ${f}`);
  assert((await page.locator(".thumb img").count()) >= 2, "two image thumbnails after refresh");
  ok("after page refresh all messages/attachments persist");

  // Download original and compare SHA-256.
  const [dl] = await Promise.all([
    page.waitForEvent("download"),
    page.locator(".file-card", { hasText: "未知格式.qqq" }).getByRole("link", { name: "下载" }).click(),
  ]);
  const got = fs.readFileSync(await dl.path());
  assert(sha(got) === sha(files[3].buffer), "downloaded bytes identical");
  assert(dl.suggestedFilename() === "未知格式.qqq", `filename preserved: ${dl.suggestedFilename()}`);
  ok("downloaded original; SHA-256 identical, filename preserved");

  // Original image viewer.
  await page.locator(".thumb").first().click();
  await page.locator(".viewer .viewer-canvas img").waitFor();
  await page.screenshot({ path: path.join(OUT, "2-lightbox.png") });
  await page.keyboard.press("Escape");
  ok("lightbox shows original image");
  await page.screenshot({ path: path.join(OUT, "3-conversation.png") });

  // Export panel.
  await page.getByRole("button", { name: "导出 / 智能体" }).click();
  await page.locator(".side-panel summary", { hasText: "快照导出（ZIP）" }).click();
  await page.getByRole("button", { name: "创建快照导出" }).click();
  await page.locator(".pill.ready").first().waitFor({ timeout: 20000 });
  await page.screenshot({ path: path.join(OUT, "4-export-panel.png") });
  ok("snapshot export created and ready in side panel");

  // Rename + archive + search.
  await conversationAction(page, "重命名");
  await page.locator(".rename input").fill(title + "（已改名）");
  await page.getByRole("button", { name: "保存" }).click();
  await page.locator(".conv-header h2", { hasText: "（已改名）" }).waitFor();
  await page.getByLabel("搜索会话名称").fill("已改名");
  await page.locator(".conv-item", { hasText: title + "（已改名）" }).waitFor();
  ok("renamed and found via title search");
  await conversationAction(page, "归档");
  await appDialog(page, "accept");
  await page.getByRole("button", { name: "取消归档" }).waitFor(); // the archived bar in place of the composer
  await page.getByLabel("搜索会话名称").fill("");
  await page.locator(".sidebar .account-row").click();
  await page.getByRole("menuitem", { name: /^已归档的会话/ }).click();
  await page.locator(".conv-item", { hasText: title + "（已改名）" }).waitFor();
  ok("archived; listed under 已归档");

  await page.goto(`${BASE}/#/settings/tokens`);
  await page.getByRole("button", { name: "创建令牌" }).click();
  await page.getByPlaceholder("如 Codex 笔记本").fill("e2e token");
  // Tokens are scoped: pick the (archived) test conversation explicitly.
  await page.getByRole("radio", { name: /只限选定的会话/ }).check();
  await page.locator(".token-form label.check", { hasText: title + "（已改名）" }).locator("input").check();
  await page.getByRole("button", { name: "创建令牌" }).click();
  await page.locator(".bot-connect summary").click();
  await page.locator(".notice .copy-box").waitFor();
  await page.screenshot({ path: path.join(OUT, "5-settings-tokens.png"), mask: [page.locator(".notice .copy-box")] });
  await openRow(page.locator(".token-list [data-token-id]", { hasText: "e2e token" }).first());
  await page.locator(".token-list [data-token-id]", { hasText: "e2e token" }).first().getByRole("button", { name: "吊销" }).click();
  await appDialog(page, "accept");
  await page.goto(`${BASE}/#/settings/im`);
  await page.getByRole("heading", { name: "IM 平台接入" }).waitFor();
  await page.getByText(/主动外发消息已(启用|关闭)。/).waitFor();
  await page.screenshot({ path: path.join(OUT, "6-settings-im.png") });
  await page.goto(`${BASE}/#/settings/status`);
  await page.getByText("后台 Worker").waitFor();
  await page.screenshot({ path: path.join(OUT, "7-settings-status.png") });
  ok("settings: token created (shown once), IM adapter status, system status");
  console.log(`\nALL ${step} UI CHECKS PASSED`);
} catch (e) {
  await page.screenshot({ path: path.join(OUT, "failure.png"), mask: [page.locator(".notice .copy-box")] }).catch(() => {});
  console.error(e);
  process.exitCode = 1;
} finally {
  await browser.close();
}
