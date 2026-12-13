// Content index (建立内容索引 / 更新索引) end to end: explicit start, progress, per-file states,
// document extraction and Chinese/English OCR, search results with page/thumbnail, source
// navigation, preview/download, files added later, deletion and cancellation while processing,
// deletion of a source, token scope and MCP references. Synthetic fixtures carry STAMP; every
// query includes it. Deletes its conversations and revokes its tokens at the end.
//   BASE_URL=... ADMIN_PASSWORD=... STAMP=... FIXTURES=<dir from make-content-fixtures.py> [SHOTS_DIR=...] node content-index-e2e.mjs
import { appDialog, conversationAction } from "./ui-helpers.mjs";
import { chromium, devices } from "playwright";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const BASE = process.env.BASE_URL ?? "http://127.0.0.1:8080";
const PASSWORD = process.env.ADMIN_PASSWORD;
const S = process.env.STAMP;
const FIX = process.env.FIXTURES;
const SHOTS = process.env.SHOTS_DIR;
const sha = (b) => crypto.createHash("sha256").update(b).digest("hex");
let step = 0;
const ok = (msg) => console.log(`✓ ${++step}. ${msg}`);
function assert(c, msg) {
  if (!c) throw new Error(`ASSERTION FAILED: ${msg}`);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const shot = async (p, name) => SHOTS && p.screenshot({ path: `${SHOTS}/${name}.png` });

let rpcId = 0;
async function mcp(token, name, args) {
  const r = await fetch(`${BASE}/mcp`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method: "tools/call", params: { name, arguments: args } }),
  });
  if (r.status !== 200) return { error: `HTTP ${r.status}` };
  const res = (await r.json()).result;
  return res.isError ? { error: res.content.map((c) => c.text).join(" ") } : res.structuredContent;
}

const browser = await chromium.launch();
const context = await browser.newContext({ viewport: { width: 1400, height: 900 }, locale: "zh-CN" });
const page = await context.newPage();
page.on("pageerror", (e) => console.error("page error:", e.message));
page.on("dialog", (d) => d.accept());
const cleanup = { convs: [], tokens: [] };
const csrf = async () => (await context.cookies(BASE)).find((x) => x.name === "__Host-cv_csrf" || x.name === "cv_csrf")?.value ?? "";
const call = async (method, p, data) => page.request.fetch(`${BASE}${p}`, { method, data, headers: { "X-CSRF-Token": await csrf() } });
const json = async (method, p, data) => {
  const r = await call(method, p, data);
  assert(r.ok(), `${method} ${p}: ${r.status()} ${await r.text()}`);
  return r.json();
};
const fixture = (name) => fs.readFileSync(path.join(FIX, name));
async function sendFiles(cid, names, text = "") {
  const ids = [];
  for (const n of names) {
    const r = await page.request.post(`${BASE}/api/conversations/${cid}/uploads?filename=${encodeURIComponent(n)}`, {
      data: fixture(n), headers: { "X-CSRF-Token": await csrf(), "Content-Type": "application/octet-stream" },
    });
    assert(r.status() === 201, `upload ${n}: ${r.status()}`);
    ids.push((await r.json()).id);
  }
  return json("POST", `/api/conversations/${cid}/messages`, { text, attachment_ids: ids });
}
const summary = (cid) => json("GET", `/api/conversations/${cid}/content-index`);
const content = async (q, extra = {}) =>
  (await json("GET", `/api/search?${new URLSearchParams({ q, types: "content", ...extra })}`)).items;
async function until(what, fn, ms = 240000) {
  const t0 = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - t0 > ms) throw new Error(`timeout waiting for ${what}`);
    await sleep(500);
  }
}
const drawer = () => page.locator(".file-drawer");
const row = (name) => drawer().locator(".file-row", { hasText: name });

try {
  await page.goto(BASE);
  await page.locator('input[autocomplete="username"]').fill(process.env.ADMIN_USERNAME ?? "admin");
  await page.getByLabel("密码").fill(PASSWORD);
  await page.getByRole("button", { name: "登录" }).click();
  await page.locator(".sidebar").waitFor();

  // ------------------------------------------------------------ uploads only store
  const C = await json("POST", "/api/conversations", { title: `内容索引演示 ${S}` });
  cleanup.convs.push(C.id);
  const first = [`采购合同-${S}.pdf`, `会议纪要-${S}.docx`, `扫描件-${S}.pdf`, `截图-${S}.png`, `照片-${S}.jpg`,
    `white-${S}.webp`, `部署说明-${S}.md`, `旧系统导出-${S}.txt`, `归档-${S}.zip`];
  const m1 = await sendFiles(C.id, first.slice(0, 4), `合同和截图 ${S}`);
  const m2 = await sendFiles(C.id, first.slice(4), `其他资料 ${S}`);
  const att = Object.fromEntries([...m1.attachments, ...m2.attachments].map((a) => [a.original_name, a]));
  await page.goto(`${BASE}/#/c/${C.id}`);
  await page.getByRole("button", { name: "文件", exact: true }).click();
  await drawer().getByRole("button", { name: "建立内容索引" }).waitFor();
  await row(`采购合同-${S}.pdf`).getByText("已存储 · 未建立内容索引").waitFor();
  await row(`归档-${S}.zip`).getByText("已存储 · 未提取内容：不支持此格式").waitFor();
  let s = await summary(C.id);
  assert(s.action === "build" && s.running === 0 && s.searchable === 0 && s.supported === 8, `summary ${JSON.stringify(s)}`);
  assert((await content(`违约金 ${S}`)).length === 0, "nothing searchable before indexing");
  await shot(page, "c1-before-index");
  ok("9 files uploaded and sent: stored only (no extraction started); drawer offers 建立内容索引, ZIP marked unsupported");

  // ------------------------------------------------------------ index, progress, non-blocking
  await drawer().getByRole("button", { name: "建立内容索引" }).click();
  await drawer().getByText(/正在提取内容，还剩 \d+ 个文件/).waitFor();
  await shot(page, "c2-progress");
  const t0 = Date.now();
  const during = await json("POST", `/api/conversations/${C.id}/messages`, { text: `索引进行中发送的消息 ${S}` });
  const sendMs = Date.now() - t0;
  await page.locator(".msg", { hasText: `索引进行中发送的消息 ${S}` }).waitFor({ timeout: 20000 });
  s = await summary(C.id);
  assert(s.running > 0, "still running while the message was sent");
  const again = await json("POST", `/api/conversations/${C.id}/content-index`, {});
  assert(again.queued === 0, `second click queues nothing (${again.queued})`);
  ok(`indexing runs in the background: progress shown, a message sent meanwhile in ${sendMs} ms, a repeated request queued 0`);
  const tIdx = Date.now();
  s = await until("index done", async () => ((x) => (x.running === 0 ? x : null))(await summary(C.id)));
  const idxSec = ((Date.now() - tIdx) / 1000).toFixed(0);
  assert(s.searchable === 8 && s.action === null, `all 8 supported files searchable: ${JSON.stringify(s)}`);
  await drawer().getByText("8 / 8 个文件的内容可搜索").waitFor();
  await row(`扫描件-${S}.pdf`).getByText("已存储 · 内容可搜索（文字识别） · 2 页").waitFor();
  await row(`采购合同-${S}.pdf`).getByText("已存储 · 内容可搜索 · 3 页").waitFor();
  assert(!(await drawer().getByRole("button", { name: /建立内容索引|更新索引/ }).count()), "no action when current");
  await shot(page, "c3-indexed");
  ok(`all 8 supported files indexed in ~${idxSec} s; drawer: 8 / 8 searchable, per-file 已存储 · 内容可搜索 (文字识别 for OCR, page counts)`);

  // ------------------------------------------------------------ search results
  await page.goto(`${BASE}/#/search?q=${encodeURIComponent(`违约金 ${S}`)}`);
  const res = page.locator(".result-list > li");
  await res.first().waitFor();
  const r0 = res.filter({ hasText: `采购合同-${S}.pdf` });
  assert(await r0.locator(".pill").innerText() === "文件内容", "type pill");
  assert((await r0.innerText()).includes("第 2 页"), `page shown: ${await r0.innerText()}`);
  assert((await r0.locator("mark").allInnerTexts()).includes("违约金"), "highlight");
  await shot(page, "c4-search-contract");
  await r0.locator("a.result").click();
  await page.waitForURL(new RegExp(`#/c/${C.id}/m/${m1.seq}/a/${att[`采购合同-${S}.pdf`].id}`));
  await page.locator(`#att-${att[`采购合同-${S}.pdf`].id}.att-highlight`).waitFor();
  await page.goBack();
  await res.first().waitFor();
  ok("「违约金」: 采购合同.pdf as 文件内容, 第 2 页, highlighted excerpt; opening it shows the source message with the file highlighted; Back returns");

  const checks = [
    [`八十五万元 ${S}`, `扫描件-${S}.pdf`, "第 2 页", "scanned PDF (OCR, Chinese)"],
    [`青松 ${S}`, `截图-${S}.png`, "图片文字识别结果", "screenshot (OCR, Chinese)"],
    [`checklist ${S}`, `截图-${S}.png`, "", "screenshot (OCR, English)"],
    [`差旅费用 ${S}`, `照片-${S}.jpg`, "", "noisy, rotated photo (OCR)"],
    [`1,908.00 ${S}`, `white-${S}.webp`, "", "WebP (OCR, figures)"],
    [`一百二十万元 ${S}`, `会议纪要-${S}.docx`, "", "DOCX"],
    [`华东仓储 ${S}`, `旧系统导出-${S}.txt`, "", "GB18030 TXT"],
    [`健康状态 ${S}`, `部署说明-${S}.md`, "", "Markdown"],
  ];
  for (const [q, name, label] of checks) {
    const items = await content(q);
    assert(items.length === 1 && items[0].filename === name, `${q} → ${items.map((i) => i.filename)}`);
    if (name.endsWith(".pdf")) assert(items[0].page, `${name} has a page`);
    else assert(items[0].page === null, `${name} has no invented page`);
    if (label) {
      await page.goto(`${BASE}/#/search?q=${encodeURIComponent(q)}`);
      await res.filter({ hasText: name }).locator(".result-meta", { hasText: label }).waitFor();
    }
  }
  ok(`found by content: ${checks.map((c) => c[3]).join("; ")}; pages only for PDFs`);

  await page.goto(`${BASE}/#/search?q=${encodeURIComponent(`青松 ${S}`)}`);
  const img = res.filter({ hasText: `截图-${S}.png` });
  await img.locator("img.result-thumb").waitFor();
  assert(await img.locator("img.result-thumb").evaluate((e) => e.naturalWidth > 0), "thumbnail loaded");
  await shot(page, "c5-search-image");
  const imageId = att[`截图-${S}.png`].id;
  const previewed = page.waitForResponse(r => new URL(r.url()).pathname === `/api/attachments/${imageId}/view`);
  await img.getByRole("button", { name: "预览", exact: true }).click();
  const prev = await previewed;
  assert(prev.status() === 200 && prev.headers()["content-type"] === "image/png", "preview inline png");
  await page.locator(".viewer-canvas img").evaluate(image => image.decode());
  await page.keyboard.press("Escape");
  await page.locator(".viewer").waitFor({ state: "detached" });
  const dl = await page.request.get(`${BASE}${await img.getByRole("link", { name: `下载 截图-${S}.png` }).getAttribute("href")}`);
  assert(sha(await dl.body()) === sha(fixture(`截图-${S}.png`)), "download = original bytes");
  ok("image result: thumbnail, 预览图片 (inline image), 下载原文件 returns the original bytes (sha256 equal)");

  // ------------------------------------------------------------ files added later
  const m3 = await sendFiles(C.id, [`新增材料-${S}.txt`], "后来补充");
  await page.goto(`${BASE}/#/c/${C.id}`);
  await page.getByRole("button", { name: "文件", exact: true }).click();
  await drawer().getByRole("button", { name: "更新索引（1 个文件）" }).waitFor();
  await row(`新增材料-${S}.txt`).getByText("已存储 · 未建立内容索引").waitFor();
  await sleep(3000);
  assert((await content(`第二批 ${S}`)).length === 0, "not indexed automatically");
  await shot(page, "c6-needs-update");
  await drawer().getByRole("button", { name: "更新索引（1 个文件）" }).click();
  await until("new file indexed", async () => (await content(`第二批 ${S}`)).length === 1, 60000);
  ok("a file sent after indexing is marked (更新索引（1 个文件）), stays unsearchable until the user updates, then is found");

  // ------------------------------------------------------------ deletion while processing
  const m4 = await sendFiles(C.id, [`长扫描-${S}.pdf`], "长扫描件");
  const longId = m4.attachments[0].id;
  await drawer().getByRole("button", { name: "更新索引（1 个文件）" }).click();
  await until("long scan processing", async () => {
    const f = (await json("GET", `/api/conversations/${C.id}/files?limit=100`)).items.find((x) => x.id === longId);
    return f.content_index.state === "processing" && f.content_index.pages_done >= 1;
  }, 120000);
  await drawer().getByText(/当前「长扫描-.*」\s?第 \d+ \/ 14 页/).waitFor();
  await shot(page, "c7-processing-pages");
  await row(`长扫描-${S}.pdf`).getByRole("button", { name: "更多文件操作" }).click();
  await page.getByRole("menuitem", { name: "删除文件", exact: true }).click();
  await appDialog(page, "accept");
  await until("deleted", async () => !(await row(`长扫描-${S}.pdf`).count()), 10000);
  assert((await content(`处理中被删除 ${S}`, { conversation_id: C.id })).length === 0, "nothing searchable right after deletion");
  s = await until("run ended", async () => ((x) => (x.running === 0 ? x : null))(await summary(C.id)), 60000);
  await sleep(4000);
  assert((await content(`处理中被删除 ${S}`, { conversation_id: C.id })).length === 0, "deleted scan never becomes searchable");
  ok("a 14-page scan deleted while being processed (page ≥1 shown in the drawer): gone from search at once, the run stopped, nothing resurrected");

  // ------------------------------------------------------------ cancel
  const m5 = await sendFiles(C.id, [`待取消-${S}.pdf`], "待取消");
  await drawer().getByRole("button", { name: "更新索引（1 个文件）" }).click();
  await drawer().getByRole("button", { name: "取消内容提取" }).waitFor();
  await until("cancel target running", async () => (await summary(C.id)).states.processing === 1, 60000);
  await drawer().getByRole("button", { name: "取消内容提取" }).click();
  await row(`待取消-${S}.pdf`).getByText("已存储 · 内容提取已取消").waitFor();
  await drawer().getByRole("button", { name: "更新索引（1 个文件）" }).waitFor();
  await sleep(4000);
  assert((await content(`会被取消 ${S}`, { conversation_id: C.id })).length === 0, "cancelled file not searchable");
  assert((await content(`违约金 ${S}`)).length === 1, "other files still searchable");
  await shot(page, "c8-cancelled");
  ok("取消 while a scan is processed: file shows 内容提取已取消, nothing of it is searchable, 更新索引 offers it again; other results unaffected");

  // ------------------------------------------------------------ delete a source message
  assert((await content(`青松 ${S}`)).length === 1, "before");
  await json("DELETE", `/api/messages/${m1.id}`);
  assert((await content(`青松 ${S}`)).length === 0 && (await content(`违约金 ${S}`)).length === 0, "message's files gone at once");
  assert((await content(`八十五万元 ${S}`)).length === 0, "scan (same message) gone");
  assert((await content(`差旅费用 ${S}`)).length === 1, "other message's file still found");
  ok("deleting the message with 4 indexed files removes all of their content results immediately (no re-index needed)");

  // ------------------------------------------------------------ tokens and MCP
  const other = await json("POST", "/api/conversations", { title: `其他会话 ${S}` });
  cleanup.convs.push(other.id);
  await sendFiles(other.id, [`部署说明-${S}.md`]);
  await json("POST", `/api/conversations/${other.id}/content-index`, {});
  await until("other indexed", async () => (await summary(other.id)).running === 0, 60000);
  const tok = await json("POST", "/api/tokens", { name: `content-e2e ${S}`, conversation_ids: [C.id] });
  cleanup.tokens.push(tok.id);
  const r = await mcp(tok.token, "search_content", { query: `健康状态 ${S}`, types: ["content"] });
  assert(r.items.length === 1 && r.items[0].conversation_id === C.id && r.items[0].attachment_id === att[`部署说明-${S}.md`].id,
    `token sees only its conversation: ${JSON.stringify(r.items.map((i) => i.conversation_id))}`);
  const scan2 = await mcp(tok.token, "search_content", { query: `差旅费用 ${S}` });
  const hit = scan2.items.find((i) => i.type === "content");
  const ga = await mcp(tok.token, "get_attachment", { attachment_id: hit.attachment_id });
  const bytes = Buffer.from(await (await fetch(ga.download.url)).arrayBuffer());
  assert(sha(bytes) === ga.sha256 && sha(bytes) === sha(fixture(`照片-${S}.jpg`)) && ga.content_index.searchable, "MCP download = original");
  const deny = await fetch(`${BASE}/api/conversations/${C.id}/content-index`, { method: "POST", headers: { Authorization: `Bearer ${tok.token}` } });
  assert(deny.status === 403, `token cannot index: ${deny.status}`);
  const outside = await mcp(tok.token, "search_content", { query: `健康状态 ${S}`, conversation_id: other.id });
  assert(outside.error && /not found/.test(outside.error), "other conversation not found for the token");
  ok("MCP (raw JSON-RPC): scoped token gets content results only from its conversation, get_attachment → original bytes (sha256 ok); indexing via token 403");

  // ------------------------------------------------------------ phone layout
  const phone = await browser.newContext({ ...devices["iPhone 13"], locale: "zh-CN" });
  await phone.addCookies(await context.cookies(BASE));
  const pp = await phone.newPage();
  await pp.goto(`${BASE}/#/c/${C.id}`);
  await pp.getByRole("button", { name: "文件", exact: true }).click();
  await pp.locator(".index-bar").waitFor();
  const w = await pp.evaluate(() => [document.documentElement.scrollWidth, window.innerWidth, document.querySelector(".index-bar").getBoundingClientRect().width]);
  assert(w[0] <= w[1] && w[2] <= w[1], `phone width ${w}`);
  await shot(pp, "c9-phone-drawer");
  await pp.goto(`${BASE}/#/search?q=${encodeURIComponent(`差旅费用 ${S}`)}`);
  await pp.locator(".result-list > li").first().waitFor();
  const w2 = await pp.evaluate(() => [document.documentElement.scrollWidth, window.innerWidth]);
  assert(w2[0] <= w2[1], `phone search width ${w2}`);
  await shot(pp, "c10-phone-search");
  await phone.close();
  ok(`phone (iPhone 13 emulation): index bar ${w[2]} px and search results fit ${w[1]} px, no horizontal scroll`);
  assert(during && m2 && m3 && m5, "fixtures");
  console.log(`ALL ${step} CHECKS PASSED`);
} catch (e) {
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/content-failure.png` }).catch(() => {});
  throw e;
} finally {
  for (const id of cleanup.tokens) await call("DELETE", `/api/tokens/${id}`).catch(() => {});
  for (const id of cleanup.convs) await call("DELETE", `/api/conversations/${id}`).catch(() => {});
  console.log(`cleanup: deleted ${cleanup.convs.length} test conversation(s), revoked ${cleanup.tokens.length} test token(s)`);
  await browser.close();
}
