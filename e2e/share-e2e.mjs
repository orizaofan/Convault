// 分享链接 (2026-11-11): a time-limited, revocable read link made in 导出与智能体.
// - Defaults: 24 小时, files included. The link is shown once with 复制链接; it is never printed here.
// - Without a session: Markdown (stored text indented, title and description), ?format=json, the file.
// - The list counts openings and file downloads; 撤销 (confirmed) makes the page and the file answer 410.
// - Phone: the section fits at 390 px.
// Synthetic data; cleans up.   BASE_URL=... ADMIN_PASSWORD=... [SHOTS_DIR=...] node share-e2e.mjs
import { chromium, request as pwRequest } from "playwright";
import crypto from "node:crypto";

const BASE = process.env.BASE_URL ?? "http://127.0.0.1:8080";
const PASSWORD = process.env.ADMIN_PASSWORD;
const SHOTS = process.env.SHOTS_DIR;
const STAMP = "S" + crypto.randomBytes(3).toString("hex").toUpperCase();
let step = 0;
const ok = (msg) => console.log(`✓ ${++step}. ${msg}`);
function assert(c, msg) {
  if (!c) throw new Error(`ASSERTION FAILED: ${msg}`);
}
// The new link is masked: a screenshot never shows a complete share link.
const shot = async (p, name) => SHOTS && p.screenshot({ path: `${SHOTS}/${name}.png`, mask: [p.locator(".share-made .copy-box")] });
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");

const browser = await chromium.launch();
async function session(viewport, extra = {}) {
  const phone = viewport.width < 500;
  const context = await browser.newContext({ viewport, locale: "zh-CN", isMobile: phone, hasTouch: phone, ...extra });
  const page = await context.newPage();
  page.on("pageerror", (e) => {
    throw new Error("page error: " + e.message);
  });
  await page.goto(BASE);
  await page.locator('input[autocomplete="username"]').fill(process.env.ADMIN_USERNAME ?? "admin");
  await page.getByLabel("密码").fill(PASSWORD);
  await page.getByRole("button", { name: "登录" }).click();
  await page.locator(".sidebar").waitFor();
  const csrf = async () => (await context.cookies(BASE)).find((x) => x.name === "__Host-cv_csrf" || x.name === "cv_csrf")?.value ?? "";
  const json = async (method, path, data) => {
    const r = await page.request.fetch(`${BASE}${path}`, { method, data, headers: { "X-CSRF-Token": await csrf() } });
    if (!r.ok()) throw new Error(`${method} ${path}: ${r.status()} ${await r.text()}`);
    return r.json();
  };
  return { context, page, json };
}

const cleanup = { convs: [] };
const A = await session({ width: 1360, height: 900 }, { permissions: ["clipboard-read", "clipboard-write"] });
const anon = await pwRequest.newContext(); // no cookies, no token: a bot holding only the link
try {
  const { page, json } = A;
  const conv = await json("POST", "/api/conversations", { title: `分享检查 ${STAMP}` });
  cleanup.convs.push(conv.id);
  await json("PATCH", `/api/conversations/${conv.id}`, { description: `合成说明 ${STAMP}` });
  const up = await json("POST", `/api/conversations/${conv.id}/uploads?filename=${encodeURIComponent("图.png")}`, PNG); // raw body
  await json("POST", `/api/conversations/${conv.id}/messages`, { text: `第一条 ${STAMP}\n第二行`, attachment_ids: [up.id] });

  // ------------------------------------------------------------ 1. create in the panel
  await page.goto(`${BASE}/#/c/${conv.id}`);
  await page.locator(".conv-header h2", { hasText: `分享检查 ${STAMP}` }).waitFor();
  await page.getByRole("button", { name: "导出 / 智能体" }).click();
  await page.locator("summary").filter({hasText:"免登录分享链接"}).click();
  const sec = page.locator("section.share-links");
  await sec.waitFor();
  assert((await sec.getByLabel("分享链接有效期").inputValue()) === "24" && (await sec.getByRole("checkbox", { name: "包含文件" }).isChecked()), "defaults: 24 小时, files included");
  await sec.getByText("目前没有有效的分享链接。").waitFor();
  await sec.getByRole("button", { name: "生成分享链接" }).click();
  const box = sec.locator(".share-made .copy-box");
  await box.waitFor();
  const link = (await box.innerText()).trim();
  assert(link.startsWith(`${BASE}/s/cvs_`), "a /s/ link on this site"); // the value itself is never printed
  await sec.locator(".share-made > .row").getByRole("button", { name: "复制链接" }).click();
  await sec.getByText("已复制").waitFor();
  assert((await page.evaluate(() => navigator.clipboard.readText())) === link, "copied as shown");
  await shot(page, "share-1-created");
  ok("导出与智能体 › 分享链接: 24 小时 and files by default; the link is shown once and copied");

  // ------------------------------------------------------------ 2. read it without a session
  const md = await anon.get(link);
  assert(md.status() === 200 && md.headers()["content-type"].startsWith("text/markdown") && md.headers()["cache-control"] === "no-store", `markdown served: ${md.status()}`);
  const text = await md.text();
  assert(text.startsWith(`# 分享检查 ${STAMP}\n`) && text.includes(`    合成说明 ${STAMP}`) && text.includes(`    第一条 ${STAMP}\n    第二行`), "title, description and indented text");
  const j = await (await anon.get(`${link}?format=json`)).json();
  const f = j.messages[0].files[0];
  assert(f.name === "图.png" && f.url.startsWith(`${link}/files/`), "JSON lists the file with its link");
  const file = await anon.get(f.url);
  assert(file.status() === 200 && Buffer.compare(await file.body(), PNG) === 0 && file.headers()["content-disposition"].startsWith("attachment"), "the file downloads, byte for byte");
  ok("without a session or token: Markdown (stored text indented), ?format=json, and the file download");

  // ------------------------------------------------------------ 3. counts and revocation
  await page.reload();
  await page.getByRole("button", { name: "导出 / 智能体" }).click();
  await page.locator("summary").filter({hasText:"免登录分享链接"}).click();
  const row = sec.locator(".share-row").first();
  await row.getByText("打开 2 次 · 下载文件 1 次").waitFor();
  await row.getByRole("button", { name: "撤销" }).click();
  await page.getByRole("alertdialog").getByRole("button", { name: "撤销链接" }).click();
  await sec.getByText("目前没有有效的分享链接。").waitFor();
  await sec.locator("details", { hasText: "已失效（1）" }).waitFor();
  assert((await anon.get(link)).status() === 410 && (await anon.get(f.url)).status() === 410, "revoked: page and file answer 410");
  ok("the list counts openings and downloads; 撤销 is confirmed and the page and file then answer 410");

  // ------------------------------------------------------------ 4. phone
  const P = await session({ width: 390, height: 844 });
  await P.page.goto(`${BASE}/#/c/${conv.id}`);
  await P.page.getByRole("button", { name: "会话操作" }).click();
  await P.page.getByRole("menuitem", { name: "导出 / 智能体" }).click();
  await P.page.locator("summary").filter({hasText:"免登录分享链接"}).click();
  const psec = P.page.locator("section.share-links");
  await psec.scrollIntoViewIfNeeded();
  await psec.getByRole("button", { name: "生成分享链接" }).click();
  await psec.locator(".share-made .copy-box").waitFor();
  assert((await P.page.evaluate(() => document.documentElement.scrollWidth - innerWidth)) <= 1, "phone: fits, the long link wraps");
  await shot(P.page, "share-2-phone");
  await P.context.close();
  ok("phone: the section and a new link fit at 390 px");
  console.log(`ALL ${step} CHECKS PASSED`);
} finally {
  // Deleting the conversation removes its share links too (and any link created above stops working).
  for (const id of cleanup.convs) await A.json("DELETE", `/api/conversations/${id}`).catch(() => {});
  console.log(`cleanup: deleted ${cleanup.convs.length} test conversation(s) with their share links`);
  await anon.dispose();
  await browser.close();
}
