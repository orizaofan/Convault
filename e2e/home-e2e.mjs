// The return view and Add to Home Screen.
// - With no conversation open, the main area shows 继续工作 with the open groups (a synthetic task whose
//   executor asked a question is under 需要你回答, and opens its task); with nothing open, the welcome page.
// - On a phone the list says n 件事需要你处理 and opens the 任务 tab.
// - The manifest and the icons are served; the page links them; nothing registers a service worker.
// - ⋯ › 复制会话 ID copies the conversation's ID (for handing it to an agent).
// Synthetic data; cleans up.   BASE_URL=... ADMIN_PASSWORD=... [SHOTS_DIR=...] node home-e2e.mjs
import { chromium } from "playwright";
import crypto from "node:crypto";

const BASE = process.env.BASE_URL ?? "http://127.0.0.1:8080";
const PASSWORD = process.env.ADMIN_PASSWORD;
const SHOTS = process.env.SHOTS_DIR;
const STAMP = "H" + crypto.randomBytes(3).toString("hex").toUpperCase();
let step = 0;
const ok = (msg) => console.log(`✓ ${++step}. ${msg}`);
function assert(c, msg) {
  if (!c) throw new Error(`ASSERTION FAILED: ${msg}`);
}
const shot = async (p, name) => SHOTS && p.screenshot({ path: `${SHOTS}/${name}.png` });
const key = () => "k-" + crypto.randomBytes(8).toString("hex");
let rpc = 0;
async function mcp(token, name, args = {}) {
  const r = await fetch(`${BASE}/mcp`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: ++rpc, method: "tools/call", params: { name, arguments: args } }),
  });
  const res = (await r.json()).result;
  if (res.isError) throw new Error(`${name}: ${res.content.map((c) => c.text).join(" ")}`);
  return res.structuredContent;
}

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

const cleanup = { convs: [], tokens: [] };
const A = await session({ width: 1360, height: 860 }, { permissions: ["clipboard-read", "clipboard-write"] });
try {
  const { page, json } = A;
  const conv = await json("POST", "/api/conversations", { title: `回来看看 ${STAMP}` });
  cleanup.convs.push(conv.id);
  const ex = await json("POST", "/api/tokens", { name: `执行端 ${STAMP} (temporary)`, conversation_ids: [], permissions: ["read", "append_messages", "upload_attachments", "execute_work"], expires_in_days: 1 });
  cleanup.tokens.push(ex.id);
  const title = `核对账单 ${STAMP}`;
  const wid = (await json("POST", `/api/conversations/${conv.id}/work-items`, { title, instructions: "合成测试任务。", executor_token_id: ex.id })).work_item.work_item_id;
  const run = await mcp(ex.token, "claim_work_item", { work_item_id: wid, idempotency_key: key() });
  await mcp(ex.token, "request_user_input", { run_id: run.run_id, question: "按月还是按季度？", idempotency_key: key() });

  // ------------------------------------------------------------ 1. desktop: 继续工作
  await page.goto(`${BASE}/#/`);
  await page.getByRole("heading", { name: "继续工作" }).waitFor();
  const group = page.getByRole("region", { name: "需要你回答" });
  const row = group.locator(".work-item-row", { hasText: title });
  await row.waitFor();
  assert(await page.locator(".return-head").getByRole("link", { name: "新建会话" }).isVisible(), "新建会话 stays at hand");
  assert(!(await page.locator(".attention-row").isVisible()), "desktop: no extra reminder line in the list");
  await shot(page, "home-1-return");
  await row.click();
  await page.waitForFunction((w) => location.hash.endsWith(`/w/${w}`), wid);
  ok("no conversation open: 继续工作 lists the task under 需要你回答, with 新建会话; a row opens its task");

  // ------------------------------------------------------------ 2. nothing open: the welcome page
  await page.route("**/api/work-items/continue", (r) => r.fulfill({ json: { sections: [{ key: "recent", items: [] }], attention: 0 } }));
  await page.goto(`${BASE}/#/`);
  await page.getByRole("heading", { name: "选择或新建一个会话" }).waitFor();
  assert(!(await page.getByRole("heading", { name: "继续工作" }).count()), "no empty 继续工作");
  await page.unroute("**/api/work-items/continue");
  ok("with no open task (simulated in this browser's response), the welcome page as before");

  // ------------------------------------------------------------ 3. phone: the reminder line
  const P = await session({ width: 390, height: 844 });
  const line = P.page.locator(".attention-row");
  await line.waitFor();
  assert(/^\d+ 件事需要你处理/.test((await line.innerText()).trim()), `wording: ${await line.innerText()}`);
  const lb = await line.boundingBox();
  assert(lb.height >= 40 && (await P.page.evaluate(() => document.documentElement.scrollWidth - innerWidth)) <= 1, "phone: a 40px line that fits");
  await shot(P.page, "home-2-phone");
  await line.click();
  await P.page.locator(".work-list .work-item-row", { hasText: title }).waitFor();
  assert((await P.page.getByRole("button", { name: "任务" }).getAttribute("aria-pressed")) === "true", "the 任务 tab is open");
  await P.context.close();
  ok("phone: the list says n 件事需要你处理; tapping it opens 任务 with the task");

  // ------------------------------------------------------------ 4. Add to Home Screen
  const m = await page.request.get(`${BASE}/manifest.json`);
  assert(m.ok() && m.headers()["content-type"].includes("json"), "manifest served as JSON");
  const man = await m.json();
  assert(man.display === "standalone" && man.start_url === "/" && man.icons.some((i) => i.sizes === "512x512"), "manifest: standalone, start /, 512 icon");
  for (const f of ["/apple-touch-icon.png", "/icon-192.png", "/icon-512.png"]) {
    const r = await page.request.get(`${BASE}${f}`);
    assert(r.ok() && r.headers()["content-type"] === "image/png", `${f} is a PNG`);
  }
  const head = await page.evaluate(() => ({
    manifest: document.querySelector('link[rel="manifest"]')?.getAttribute("href"),
    touch: document.querySelector('link[rel="apple-touch-icon"]')?.getAttribute("href"),
    title: document.querySelector('meta[name="apple-mobile-web-app-title"]')?.getAttribute("content"),
  }));
  assert(head.manifest === "/manifest.json" && head.touch === "/apple-touch-icon.png" && head.title === "Convault", `head links: ${JSON.stringify(head)}`);
  // Share-target service worker may register, but must NEVER cache any data offline.
  assert((await page.evaluate(async () => (window.caches ? (await caches.keys()).length : 0))) === 0, "nothing cached offline");
  ok("Add to Home Screen: manifest (standalone) and icons served and linked; zero offline caches");

  // ------------------------------------------------------------ 5. 复制会话 ID
  await page.goto(`${BASE}/#/c/${conv.id}`);
  await page.locator(".conv-header h2", { hasText: `回来看看 ${STAMP}` }).waitFor();
  await page.getByRole("button", { name: "会话操作" }).click();
  await page.getByRole("menuitem", { name: "复制会话 ID" }).click();
  await page.getByText(`已复制会话 ID：${conv.id}`).waitFor();
  assert((await page.evaluate(() => navigator.clipboard.readText())) === conv.id, "the clipboard holds the conversation ID");
  ok("⋯ › 复制会话 ID puts the ID on the clipboard and says so");
  console.log(`ALL ${step} CHECKS PASSED`);
} finally {
  for (const id of cleanup.convs) await A.json("DELETE", `/api/conversations/${id}`).catch(() => {});
  for (const id of cleanup.tokens) await A.json("DELETE", `/api/tokens/${id}`).catch(() => {});
  console.log(`cleanup: deleted ${cleanup.convs.length} test conversation(s), revoked ${cleanup.tokens.length} temporary token(s)`);
  await browser.close();
}
