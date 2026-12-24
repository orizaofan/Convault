// End-to-end verification for the 2026-11-21 4-feature batch:
// 1. NewConversation: private + auto_index + explicit agent token grant at creation; auto content indexing
// 2. Markdown rendered/source toggle (inert raw HTML) + PDF page-by-page preview + search hit page jump
// 3. PWA manifest/sw.js + Web Share Target (#/share) + native microphone Voice Memo -> inline <audio> card
// 4. Scheduled / recurring Work Items: create, Grok-Bot-style enable/disable switch, Run now -> WorkItem
// 5. English + 390 px mobile dark mode layout & zero console/page errors
import { chromium } from "playwright";
import crypto from "node:crypto";

const BASE = process.env.BASE_URL ?? "http://127.0.0.1:8080";
const PASSWORD = process.env.ADMIN_PASSWORD;
const SHOTS = process.env.SHOTS_DIR;
const STAMP = "B" + crypto.randomBytes(3).toString("hex").toUpperCase();
const shot = async (p, name) => SHOTS && p.screenshot({ path: `${SHOTS}/${name}.png` });

let step = 0;
const ok = (msg) => console.log(`✓ ${++step}. ${msg}`);
function assert(cond, msg) {
  if (!cond) throw new Error(`ASSERTION FAILED: ${msg}`);
}

/** Build a valid 2-page PDF with distinct ASCII text on page 1 and page 2 so both pypdfium2 and PDF text extraction succeed. */
function makeTwoPagePdf(p1Text, p2Text) {
  const objs = [
    "1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n",
    "2 0 obj\n<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>\nendobj\n",
    "3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 5 0 R >> >> /Contents 6 0 R >>\nendobj\n",
    "4 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 5 0 R >> >> /Contents 7 0 R >>\nendobj\n",
    "5 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n",
  ];
  const s1 = `BT /F1 18 Tf 72 740 Td (${p1Text}) Tj ET`;
  const s2 = `BT /F1 18 Tf 72 740 Td (${p2Text}) Tj ET`;
  objs.push(`6 0 obj\n<< /Length ${Buffer.byteLength(s1)} >>\nstream\n${s1}\nendstream\nendobj\n`);
  objs.push(`7 0 obj\n<< /Length ${Buffer.byteLength(s2)} >>\nstream\n${s2}\nendstream\nendobj\n`);

  let out = "%PDF-1.4\n";
  const offsets = [0];
  for (const o of objs) {
    offsets.push(Buffer.byteLength(out));
    out += o;
  }
  const xrefPos = Buffer.byteLength(out);
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i <= objs.length; i++) {
    out += `${String(offsets[i]).padStart(10, "0")} 00000 n \n`;
  }
  out += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xrefPos}\n%%EOF\n`;
  return Buffer.from(out, "utf8");
}

const browser = await chromium.launch({
  args: ["--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream"],
});

async function session(locale, viewport, scheme = "light") {
  const context = await browser.newContext({
    viewport,
    locale,
    colorScheme: scheme,
    isMobile: viewport.width < 500,
    hasTouch: viewport.width < 500,
    permissions: ["microphone"],
  });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  page.on("dialog", (d) => {
    errors.push("unexpected dialog: " + d.message());
    d.dismiss();
  });
  await page.goto(BASE);
  await page.locator('input[autocomplete="username"]').fill(process.env.ADMIN_USERNAME ?? "admin");
  await page.getByLabel(locale.startsWith("zh") ? "密码" : "Password").fill(PASSWORD);
  await page.getByRole("button", { name: locale.startsWith("zh") ? "登录" : "Sign in" }).click();
  await page.locator(".sidebar").waitFor();
  const csrf = async () => (await context.cookies(BASE)).find((x) => /cv_csrf/.test(x.name))?.value ?? "";
  const json = async (method, path, data) => {
    const r = await page.request.fetch(`${BASE}${path}`, {
      method,
      data,
      headers: { "X-CSRF-Token": await csrf() },
    });
    if (!r.ok()) throw new Error(`${method} ${path}: ${r.status()} ${await r.text()}`);
    return r.json();
  };
  const upload = async (cid, name, body) =>
    (
      await page.request.fetch(`${BASE}/api/conversations/${cid}/uploads?filename=${encodeURIComponent(name)}`, {
        method: "POST",
        data: body,
        headers: { "X-CSRF-Token": await csrf(), "Content-Type": "application/octet-stream" },
      })
    ).json();
  return { context, page, json, upload, errors };
}

const S = await session("zh-CN", { width: 1440, height: 900 });
const cleanupConvs = [];
const cleanupTokens = [];

try {
  const { page, json, upload } = S;

  // Create an executor token with empty initial scope
  const tokCreated = await json("POST", "/api/tokens", {
    name: `测试执行端 ${STAMP}`,
    permissions: ["read", "append_messages", "upload_attachments", "execute_work"],
    scope: "selected",
    conversation_ids: [],
    expires_in_days: 7,
  });
  cleanupTokens.push(tokCreated.id);

  // 1. NewConversation: private + auto_index + explicit agent grant
  await page.goto(`${BASE}/#/new`);
  await page.getByLabel("新会话名称").fill(`新功能验收 ${STAMP}`);
  await page.getByLabel(/新文件自动提取内容索引/).check();
  await page.getByLabel(/设为私密会话/).check();
  await page.locator(".new-conv-agents summary").click();
  await page.locator(".new-conv-agent-row", { hasText: `测试执行端 ${STAMP}` }).locator('input[type="checkbox"]').check();
  // Layout assertions: checkboxes stay compact (<=24px) and agent list has no horizontal overflow
  const newLayout = await page.evaluate(() => {
    const cbs = [...document.querySelectorAll('.new-conv-options input[type="checkbox"]')].map((el) => {
      const r = el.getBoundingClientRect();
      return { w: r.width, h: r.height };
    });
    const list = document.querySelector(".new-conv-agent-list");
    return { cbs, listOverflow: list ? list.scrollWidth - list.clientWidth : 0 };
  });
  assert(newLayout.cbs.length >= 3 && newLayout.cbs.every((b) => b.w <= 24 && b.h <= 24), `compact checkboxes: ${JSON.stringify(newLayout.cbs)}`);
  assert(newLayout.listOverflow <= 1, `no horizontal overflow in agent list (${newLayout.listOverflow}px)`);
  await shot(page, "01-new-conversation");
  await page.getByRole("button", { name: "创建" }).click();
  await page.waitForURL(/#\/c\/conv_/);
  const convId = page.url().split("#/c/")[1].split("/")[0];
  cleanupConvs.push(convId);

  const convDetail = await json("GET", `/api/conversations/${convId}`);
  assert(convDetail.private === true, "conversation created as private");
  assert(convDetail.auto_index === true, "conversation created with auto_index=true");

  // Verify the granted executor token can read this private conversation
  const agentCheck = await page.request.fetch(`${BASE}/api/conversations/${convId}`, {
    headers: { Authorization: `Bearer ${tokCreated.token}` },
  });
  assert(agentCheck.status() === 200, `granted token reads private conversation (${agentCheck.status()})`);
  ok("NewConversation creates private + auto_index conversation and grants scoped executor token immediately");

  // 2. Upload 2-page PDF + Markdown file -> auto-indexed without manual click!
  const p1Key = `ALPHAONE${STAMP}`;
  const p2Key = `BETATWO${STAMP}`;
  const pdfBuf = makeTwoPagePdf(`Page One ${p1Key}`, `Page Two ${p2Key}`);
  const mdBuf = Buffer.from(
    [
      `# 项目方案 ${STAMP}`,
      "",
      "| 模块 | 状态 |",
      "| --- | --- |",
      "| PDF | 已完成 |",
      "",
      "- [x] 支持排版预览",
      "",
      "```python",
      "print('hello convault')",
      "```",
      "",
      `<script>window.__xss_${STAMP} = 1;</script>`,
    ].join("\n"),
    "utf8",
  );
  const pdfAtt = await upload(convId, "report.pdf", pdfBuf);
  const mdAtt = await upload(convId, "guide.md", mdBuf);
  await json("POST", `/api/conversations/${convId}/messages`, {
    text: `上传测试资料 ${STAMP}`,
    attachment_ids: [pdfAtt.id, mdAtt.id],
  });

  // Poll content-index until worker finishes auto-indexing report.pdf & guide.md
  let indexed = false;
  for (let i = 0; i < 30; i++) {
    const summary = await json("GET", `/api/conversations/${convId}/content-index`);
    if (summary.auto_index === true && summary.searchable >= 2 && summary.running === 0) {
      indexed = true;
      break;
    }
    await page.waitForTimeout(500);
  }
  assert(indexed, "auto_index automatically indexed newly sent PDF and Markdown files");
  ok("auto_index automatically extracts searchable text from newly sent files in background");

  // 3. Markdown rendered/source toggle & XSS inertness
  await page.reload();
  await page.getByRole("button", { name: "预览 guide.md" }).first().click();
  const mdRendered = page.locator(".md-rendered");
  await mdRendered.waitFor();
  assert((await mdRendered.locator("h1").innerText()).includes(`项目方案 ${STAMP}`), "Markdown h1 rendered");
  assert((await mdRendered.locator("table.md-table td").first().innerText()) === "PDF", "Markdown table rendered");
  assert((await page.locator(".viewer script").count()) === 0, "raw <script> in Markdown is never injected as DOM element");
  assert((await mdRendered.innerText()).includes(`<script>window.__xss_${STAMP}`), "raw HTML shown as literal text");
  await shot(page, "02-markdown-preview");

  // Switch to Source and back, then trigger find -> auto switches to Source
  await page.getByRole("button", { name: "原文" }).click();
  await page.locator(".text-preview-scroll ol li").first().waitFor();
  await page.getByRole("button", { name: "排版" }).click();
  await mdRendered.waitFor();
  await page.getByLabel("在文件中查找").fill("python");
  await page.getByText("第 1 处，共 1 行").waitFor();
  await page.keyboard.press("Escape");
  await page.keyboard.press("Escape");
  await page.locator(".viewer").waitFor({ state: "detached" });
  ok("Markdown preview defaults to safe rendered typography, switches to source, and auto-switches on search");

  // 4. PDF page-by-page preview & search result page jump
  await page.getByRole("button", { name: "预览 report.pdf" }).first().click();
  const pdfPreview = page.locator(".pdf-preview");
  await pdfPreview.waitFor();
  const pageInput = pdfPreview.getByLabel("页码");
  assert((await pageInput.inputValue()) === "1", "PDF opens on page 1");
  await pdfPreview.getByText("共 2 页").waitFor();
  await page.waitForFunction(() => {
    const img = document.querySelector(".pdf-page-img");
    return img && img.complete && img.naturalWidth > 100;
  });
  await pdfPreview.getByRole("button", { name: "下一页" }).click();
  assert((await pageInput.inputValue()) === "2", "Next button steps to page 2");
  await page.waitForFunction(() => {
    const img = document.querySelector(".pdf-page-img");
    return img && img.complete && img.naturalWidth > 100;
  });
  await shot(page, "03-pdf-preview");
  await page.keyboard.press("Escape");
  await page.locator(".viewer").waitFor({ state: "detached" });

  // Search for page 2 keyword and jump directly to page 2
  await page.goto(`${BASE}/#/search?q=${encodeURIComponent(p2Key)}`);
  const jumpBtn = page.getByRole("button", { name: "预览第 2 页" }).first();
  await jumpBtn.waitFor();
  await jumpBtn.click();
  await pdfPreview.waitFor();
  assert((await pdfPreview.getByLabel("页码").inputValue()) === "2", "Search hit opens PDF directly at page 2");
  await page.keyboard.press("Escape");
  ok("PDF viewer renders pages server-side and jumps directly to matched page from search results");

  // 5. PWA manifest + sw.js + ShareTargetView (#/share) + Voice Memo recording
  const manifestRes = await page.request.fetch(`${BASE}/manifest.json`);
  assert(manifestRes.status() === 200, "manifest.json served");
  const manifestJson = await manifestRes.json();
  assert(manifestJson.share_target?.action === "/share-target", "manifest declares Web Share Target");
  const swRes = await page.request.fetch(`${BASE}/sw.js`);
  assert(swRes.status() === 200, "sw.js served");

  await page.goto(`${BASE}/#/share?title=${encodeURIComponent("分享标题")}&text=${encodeURIComponent(`系统分享正文 ${STAMP}`)}&url=${encodeURIComponent("https://example.com/shared")}`);
  await page.getByLabel("目标会话").selectOption(convId);
  await shot(page, "04-share-target");
  await page.locator(".share-target-body button[type=submit]").click();
  await page.waitForURL(new RegExp(`#/c/${convId}$`));
  await page.getByText(`系统分享正文 ${STAMP}`).waitFor();

  // Voice memo recording via fake media stream (with live Web Audio level meter & device info)
  const micBtn = page.getByRole("button", { name: "录音速记" });
  await micBtn.waitFor();
  await micBtn.click();
  await page.locator(".voice-rec-bar").waitFor();
  await page.waitForFunction(() => document.querySelector(".voice-meter")?.getAttribute("data-signal") === "active", { timeout: 6000 });
  await page.waitForTimeout(800);
  // Assert recording bar aligns with composer-row and shows live waveform bars
  const recAlign = await page.evaluate(() => {
    const bar = document.querySelector(".voice-rec-bar")?.getBoundingClientRect();
    const row = document.querySelector(".composer-row")?.getBoundingClientRect();
    const meterBars = document.querySelectorAll(".voice-meter-bar").length;
    return bar && row ? { dLeft: Math.abs(bar.left - row.left), dRight: Math.abs(bar.right - row.right), meterBars } : null;
  });
  assert(recAlign && recAlign.dLeft <= 2 && recAlign.dRight <= 2 && recAlign.meterBars === 32, `voice-rec-bar aligns with composer-row and renders 32 live bars: ${JSON.stringify(recAlign)}`);
  await shot(page, "05-voice-recording");
  await page.getByRole("button", { name: "完成录音" }).click();
  await page.locator(".pending.done", { hasText: /语音速记-20\d{6}-\d{6}\.wav/ }).waitFor({ timeout: 10000 });
  const preDur = await page.waitForFunction(() => {
    const a = document.querySelector(".pending-audio");
    return a && Number.isFinite(a.duration) && a.duration > 0 ? a.duration : 0;
  }, { timeout: 6000 });
  assert((await preDur.jsonValue()) > 0, "pre-send audio preview loads real duration before sending");
  await page.getByRole("button", { name: "发送" }).click();
  const audioCard = page.locator(".audio-card").first();
  await audioCard.waitFor();
  const audioSrc = await audioCard.locator("audio").getAttribute("src");
  const audioFetch = await page.request.fetch(`${BASE}${audioSrc}`);
  assert(audioFetch.status() === 200 && (audioFetch.headers()["content-type"] ?? "") === "audio/wav", `inline audio serves audio/wav (got ${audioFetch.headers()["content-type"]})`);
  const dur = await page.waitForFunction(() => {
    const a = document.querySelector(".audio-card audio");
    return a && Number.isFinite(a.duration) && a.duration > 0 ? a.duration : 0;
  }, { timeout: 8000 });
  assert((await dur.jsonValue()) > 0, "recorded WAV audio loads real duration in <audio>");
  await audioCard.locator("audio").evaluate(audio => audio.play());
  await page.waitForFunction(() => {
    const audio = document.querySelector(".audio-card audio");
    return audio && (audio.currentTime > 0.2 || audio.ended);
  }, null, { timeout: 10000 });
  await audioCard.locator("audio").evaluate(audio => audio.pause());
  ok("PWA Share Target saves shared content and Voice Memo records universal WAV & renders playable <audio> player");

  // 6. Scheduled / recurring Work Items in WorkPanel
  await page.locator(".conv-header").getByRole("button", { name: /^任务/ }).click();
  const schedSec = page.locator(".schedule-section");
  await page.locator(".schedule-fold summary").click();
  await schedSec.waitFor();
  await schedSec.getByRole("button", { name: "新建定时" }).click();
  await schedSec.getByLabel("定时任务名称").fill(`每日巡检 ${STAMP}`);
  await schedSec.getByLabel("任务指令").fill(`汇总今日新增资料 ${STAMP}`);
  await schedSec.getByRole("button", { name: "每周" }).click();
  await schedSec.locator(".agent-option", { hasText: `测试执行端 ${STAMP}` }).click();
  await shot(page, "06-schedule-form");
  await schedSec.getByRole("button", { name: "创建定时任务" }).click();

  const card = schedSec.locator(".schedule-card", { hasText: `每日巡检 ${STAMP}` });
  await card.waitFor();
  await shot(page, "07-schedule-card-and-audio");
  const sw = card.getByRole("switch");
  assert((await sw.getAttribute("aria-checked")) === "true", "schedule starts enabled");
  await sw.click();
  await page.waitForFunction((title) => {
    const el = [...document.querySelectorAll(".schedule-card")].find((c) => c.textContent?.includes(title));
    return el?.querySelector('[role="switch"]')?.getAttribute("aria-checked") === "false";
  }, `每日巡检 ${STAMP}`);
  assert((await card.innerText()).includes("已暂停"), "paused state shown honestly");
  await sw.click();
  await page.waitForFunction((title) => {
    const el = [...document.querySelectorAll(".schedule-card")].find((c) => c.textContent?.includes(title));
    return el?.querySelector('[role="switch"]')?.getAttribute("aria-checked") === "true";
  }, `每日巡检 ${STAMP}`);

  // Run now -> creates WorkItem and opens detail view
  await card.getByRole("button", { name: "立即运行" }).click();
  await page.locator(".work-panel").getByRole("button", { name: "返回任务列表" }).waitFor();
  await page.locator(".work-panel").getByText(`每日巡检 ${STAMP}`).first().waitFor();
  await page.locator(".work-panel .work-reqs summary").click();
  await page.locator(".work-panel").getByText(`汇总今日新增资料 ${STAMP}`).first().waitFor();
  ok("Scheduled task created, toggled off/on via switch, and triggered into a live WorkItem");

  // 7. English + 390px dark mobile check
  const P = await session("en-US", { width: 390, height: 844 }, "dark");
  await P.page.goto(`${BASE}/#/c/${convId}`);
  await P.page.getByRole("button", { name: "Preview guide.md" }).first().click();
  await P.page.locator(".md-rendered").waitFor();
  assert(await P.page.getByRole("button", { name: "Rendered" }).isVisible(), "English Rendered button visible");
  const overflow = await P.page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  assert(overflow <= 1, `390px dark mode has no horizontal overflow (${overflow}px)`);
  await P.page.getByRole("button", { name: "Close preview" }).click();
  assert(!P.errors.length, `English mobile page errors: ${P.errors.join("; ")}`);
  await P.context.close();
  ok("English UI & 390px dark theme render cleanly with zero horizontal overflow");

  assert(!S.errors.length, `Desktop page errors: ${S.errors.join("; ")}`);
  console.log(`ALL ${step} BATCH FEATURE CHECKS PASSED`);
} finally {
  for (const id of cleanupConvs) await S.json("DELETE", `/api/conversations/${id}`).catch(() => {});
  for (const tid of cleanupTokens) await S.json("DELETE", `/api/tokens/${tid}`).catch(() => {});
  await browser.close();
}
