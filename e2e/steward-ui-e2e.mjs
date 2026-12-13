// Settings → 管家: configure, see the honest waiting state, a scripted pass (MCP, no model), the plain-language
// history with details and undo, a decision surfaced once in the sidebar, memory correction; phone layout.
// Synthetic data; resets the Steward to paused at the end. Isolated deployments only (it uses the single
// Steward assignment).   BASE_URL=... ADMIN_PASSWORD=... [SHOTS_DIR=...] node steward-ui-e2e.mjs
import { chromium } from "playwright";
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
const shot = async (p, name) => SHOTS && p.screenshot({ path: `${SHOTS}/${name}.png`, fullPage: true });
const key = () => "k-" + crypto.randomBytes(8).toString("hex");
let rpc = 0;
async function mcp(token, name, args) {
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
async function session(viewport) {
  const context = await browser.newContext({ viewport, locale: "zh-CN", isMobile: viewport.width < 500, hasTouch: viewport.width < 500 });
  const page = await context.newPage();
  page.on("pageerror", (e) => {
    throw new Error("page error: " + e.message);
  });
  await page.goto(BASE);
  await page.getByLabel("用户名").fill(process.env.ADMIN_USERNAME ?? "admin");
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
const A = await session({ width: 1440, height: 900 });
try {
  const { page, json } = A;
  const c1 = await json("POST", "/api/conversations", { title: `zz 杂项 ${STAMP}` });
  const c2 = await json("POST", "/api/conversations", { title: `报价 ${STAMP}` });
  const c3 = await json("POST", "/api/conversations", { title: `报价续 ${STAMP}` });
  cleanup.convs.push(c1.id, c2.id, c3.id);
  const m = await json("POST", `/api/conversations/${c1.id}/messages`, { text: "资料" });
  const ex = await json("POST", "/api/tokens", { name: `管家执行端 ${STAMP}`, conversation_ids: [], permissions: ["read", "append_messages", "upload_attachments", "execute_work"], expires_in_days: 1 });
  cleanup.tokens.push(ex.id);

  // ------------------------------------------------------------ configure in the UI
  await page.goto(`${BASE}/#/settings/steward`);
  const stewardHelp = page.getByRole("button", { name: "管家 · 使用帮助" });
  await stewardHelp.click();
  const guide = page.getByRole("dialog", { name: "使用帮助" });
  await guide.getByRole("heading", { name: "管家是什么？" }).waitFor();
  assert((await guide.innerText()).includes("不会在你的电脑上安装定时任务"), "help explains who schedules polling");
  await page.keyboard.press("Escape");
  await guide.waitFor({ state: "hidden" });
  const cfg = page.locator(".steward-config");
  if ((await cfg.getAttribute("open")) === null) await cfg.locator(":scope > summary").click(); // already configured: expand
  await cfg.getByLabel("执行者").selectOption(ex.id);
  await cfg.locator(".steward-options > summary").click();
  await cfg.getByRole("radio", { name: "仅选定会话" }).check();
  for (const c of [c1, c2, c3]) await cfg.locator("label.check", { hasText: c.title }).locator("input").check();
  await cfg.locator("label.check", { hasText: "为新文件建立内容索引" }).locator("input").check();
  await cfg.locator("label.check", { hasText: "直接改会话标题" }).locator("input").check();
  await cfg.locator("label.check", { hasText: "提出关联、重复或合并建议" }).locator("input").check();
  await cfg.getByLabel("你的偏好（管家必须遵守）").fill("标题用中文。");
  await cfg.getByRole("button", { name: /^(保存并启用|保存)$/ }).first().click();
  await page.locator(".steward-state", { hasText: "待处理" }).waitFor();
  assert((await page.locator(".steward-state").innerText()).includes("等待执行者领取"), "due work waits for the executor, without diagnosing its schedule");
  await shot(page, "steward-1-waiting");
  ok("configured in Settings → 管家; due work is shown as waiting for the executor to poll");

  // ------------------------------------------------------------ a scripted pass
  const order = async () => (await json("GET", "/api/conversations?limit=100")).items.map((c) => c.id).filter((id) => cleanup.convs.includes(id));
  const orderBefore = await order();
  const aid = (await json("GET", "/api/steward")).assignment_id;
  const b = await mcp(ex.token, "claim_steward_run", { assignment_id: aid, idempotency_key: key() });
  await mcp(ex.token, "steward_update_conversation", { run_id: b.run_id, conversation_id: c1.id, title: `项目资料 ${STAMP}`, expected_title: c1.title, reason: "标题更清楚" });
  await mcp(ex.token, "steward_propose", { run_id: b.run_id, kind: "merge", conversation_ids: [c2.id, c3.id], summary: "这两个会话可能属于同一个报价任务。", reason: "标题相近，时间接近" });
  await mcp(ex.token, "steward_write_memory", { run_id: b.run_id, kind: "convention", basis: "observation", text: `资料类会话用『项目资料』开头。${STAMP}`, source_refs: [m.id] });
  await mcp(ex.token, "finish_steward_run", { run_id: b.run_id, idempotency_key: key(), summary: `改了 1 个标题。发现 2 个会话可能属于同一个任务。（${STAMP}）`, checkpoint: { completed: ["改标题"], unfinished: [], next_focus: [] }, attention: "报价两个会话是否合并？" });
  await page.reload();
  await page.locator(".steward-run", { hasText: STAMP }).waitFor();
  await page.goto(`${BASE}/#/`);
  await page.locator(".foot-link", { hasText: "管家有 1 件事需要你决定" }).click({ timeout: 70000 });
  await page.locator(".steward-run", { hasText: STAMP }).waitFor();
  await shot(page, "steward-2-after-pass");
  ok("the pass reads as one plain sentence; the decision appears in Settings and once in the sidebar");

  // ------------------------------------------------------------ details, undo, decide, memory
  const run = page.locator(".steward-run", { hasText: STAMP });
  await run.locator("summary", { hasText: "详情" }).click();
  await run.getByRole("button", { name: "撤销" }).click();
  await run.locator(".tag", { hasText: "已撤销" }).waitFor();
  assert((await json("GET", `/api/conversations/${c1.id}`)).title === c1.title, "title restored");
  await page.locator(".steward-card", { hasText: "可能属于同一个报价任务" }).getByRole("button", { name: "不采纳" }).click();
  await page.locator(".steward-card", { hasText: "可能属于同一个报价任务" }).waitFor({ state: "detached" });
  const note = page.locator(".steward-note", { hasText: STAMP });
  await note.getByRole("button", { name: "更正" }).click();
  await note.getByLabel("更正笔记").fill(`资料类会话用『日期 项目资料』开头（我的偏好）${STAMP}`);
  await note.getByRole("button", { name: "保存更正" }).click();

  await note.getByLabel("更正笔记").waitFor({ state: "detached" });
  const mine = page.locator(".steward-note", { hasText: `我的偏好）${STAMP}` });
  await mine.locator("text=你的指示").waitFor();
  const noteText = await mine.innerText();
  assert(noteText.includes("你的指示"), `basis becomes the user instruction: ${noteText}`);
  await mine.getByRole("button", { name: "历史" }).click();
  await page.locator(".steward-history", { hasText: "第 1 次" }).waitFor();
  await shot(page, "steward-3-memory");
  await page.goto(`${BASE}/#/`);
  assert(JSON.stringify(await order()) === JSON.stringify(orderBefore), "conversation order unchanged by maintenance");
  await page.locator(".foot-link", { hasText: "管家有" }).waitFor({ state: "detached", timeout: 5000 });
  ok("undo restored the title; rejecting cleared the sidebar line; a memory correction is recorded with history; the conversation order is unchanged");

  // ------------------------------------------------------------ phone
  const B = await session({ width: 390, height: 844 });
  await B.page.goto(`${BASE}/#/settings/steward`);
  await B.page.getByRole("button", { name: "管家 · 使用帮助" }).waitFor();
  const overflow = await B.page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  assert(overflow <= 1, `no horizontal scroll (${overflow})`);
  await shot(B.page, "steward-4-phone");
  await B.context.close();
  ok("the 管家 page fits a phone");
  console.log(`ALL ${step} CHECKS PASSED`);
} finally {
  await A.json("PUT", "/api/steward", { executor_token_id: null, conversation_ids: [], interval_minutes: 1440, actions: {}, preferences: "", paused: true }).catch(() => {});
  for (const id of cleanup.convs) await A.json("DELETE", `/api/conversations/${id}`).catch(() => {});
  for (const id of cleanup.tokens) await A.json("DELETE", `/api/tokens/${id}`).catch(() => {});
  console.log(`cleanup: deleted ${cleanup.convs.length} test conversation(s), revoked ${cleanup.tokens.length} test token(s), Steward reset to paused`);
  await browser.close();
}
