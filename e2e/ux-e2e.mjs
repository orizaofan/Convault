// 快速跳转, copying, the 回到底部 / new-message button and Ctrl+Enter in task boxes.
// - Ctrl+K opens and closes the palette; focus stays in it and comes back; IME Enter opens nothing;
//   the highlighted option survives a shrinking list; listing a new result does not mark it seen;
//   it does not open over another dialog.
// - Copy reports success only after the clipboard accepted the text, and says so when it refuses.
// - The new-message count counts arrivals after the reader left the bottom, once each (repeated polls
//   and loaded history never count), and the button floats without moving the stream.
// - Ctrl+Enter in a task box submits once, like the button; not while composing.
// Synthetic data; cleans up.   BASE_URL=... ADMIN_PASSWORD=... [SHOTS_DIR=...] node ux-e2e.mjs
import { chromium } from "playwright";
import crypto from "node:crypto";

const BASE = process.env.BASE_URL ?? "http://127.0.0.1:8080";
const PASSWORD = process.env.ADMIN_PASSWORD;
const SHOTS = process.env.SHOTS_DIR;
const STAMP = "U" + crypto.randomBytes(3).toString("hex").toUpperCase();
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
  const context = await browser.newContext({ viewport, locale: "zh-CN", isMobile: viewport.width < 500, hasTouch: viewport.width < 500, ...extra });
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
const focused = (page) => page.evaluate(() => document.activeElement?.getAttribute("aria-label") ?? document.activeElement?.textContent ?? "");
const palette = (page) => page.locator(".cmd-palette");
const selected = (page) => page.locator('.cmd-item[aria-selected="true"] .cmd-item-title').innerText();
const highlighted = (page, title) => page.locator('.cmd-item[aria-selected="true"] .cmd-item-title').filter({ hasText: new RegExp(`^${title}$`) }).waitFor();
const newResults = async (json) => (await json("GET", "/api/work-items/continue")).sections.find((s) => s.key === "new_results")?.items ?? [];

const cleanup = { convs: [], tokens: [] };
const A = await session({ width: 1360, height: 860 }, { permissions: ["clipboard-read", "clipboard-write"] });
try {
  const { page, json } = A;
  const conv = await json("POST", "/api/conversations", { title: `跳转甲 ${STAMP}` });
  const conv2 = await json("POST", "/api/conversations", { title: `跳转乙 ${STAMP}` });
  cleanup.convs.push(conv.id, conv2.id);
  const ex = await json("POST", "/api/tokens", { name: `执行端 ${STAMP} (temporary)`, conversation_ids: [], permissions: ["read", "append_messages", "upload_attachments", "execute_work"], expires_in_days: 1 });
  cleanup.tokens.push(ex.id);
  const note = await json("POST", `/api/conversations/${conv.id}/messages`, { text: `资料 ${STAMP}：第一行\n第二行` });
  const wid = (await json("POST", `/api/conversations/${conv.id}/work-items`, { title: `周报 ${STAMP}`, instructions: "写周报。", material_ids: [note.id], executor_token_id: ex.id })).work_item.work_item_id;
  const run = await mcp(ex.token, "claim_work_item", { work_item_id: wid, idempotency_key: key() });
  await mcp(ex.token, "submit_work_result", { run_id: run.run_id, summary: "周报写好了。", idempotency_key: key() });

  // ------------------------------------------------------------ 1. open, keyboard, focus, IME, toggle
  await page.goto(`${BASE}/#/`);
  const trigger = page.getByRole("button", { name: "快速跳转" });
  await trigger.focus();
  await page.keyboard.press("Control+k");
  await palette(page).waitFor();
  const box = page.getByRole("combobox", { name: "跳转到任务、会话或设置" });
  assert(await box.evaluate((el) => el === document.activeElement), "the box has focus");
  await page.keyboard.press("Tab");
  assert(await palette(page).getByRole("button", { name: "关闭" }).evaluate((el) => el === document.activeElement), "Tab reaches the close button");
  await page.keyboard.press("Shift+Tab");
  assert(await box.evaluate((el) => el === document.activeElement), "Shift+Tab returns to the search box");
  await box.fill(STAMP);
  await page.locator(".cmd-item", { hasText: `跳转乙 ${STAMP}` }).waitFor();
  const groups = await page.locator('.cmd-list [role="group"]').evaluateAll((gs) => gs.map((g) => g.getAttribute("aria-labelledby")));
  assert(groups[0] === "cmd-g-任务" && groups.at(-2) === "cmd-g-搜索" && groups.at(-1) === "cmd-g-新建", `matches, then search and create: ${groups}`);
  const row = page.locator(".cmd-item", { hasText: `周报 ${STAMP}` });
  assert((await row.innerText()).includes(`执行端 ${STAMP}`), "the task shows its executor");
  assert((await row.locator(".work-status").count()) === 1, "and its status chip");
  // Down three times: the second conversation; then narrow the query so the list shrinks.
  for (let i = 0; i < 2; i++) await page.keyboard.press("ArrowDown");
  assert((await selected(page)) === `跳转乙 ${STAMP}` || (await selected(page)) === `跳转甲 ${STAMP}`, await selected(page));
  assert((await box.getAttribute("aria-activedescendant")) === (await page.locator('.cmd-item[aria-selected="true"]').getAttribute("id")), "activedescendant follows");
  await box.fill(`跳转乙 ${STAMP}`);
  await page.locator(".cmd-item", { hasText: `跳转甲 ${STAMP}` }).waitFor({ state: "detached" });
  assert((await selected(page)) === `跳转乙 ${STAMP}`, `a new query starts at its first match: ${await selected(page)}`);
  // An Enter that commits an IME candidate opens nothing.
  await box.dispatchEvent("compositionstart");
  await page.keyboard.press("Enter");
  assert(await palette(page).isVisible(), "IME Enter keeps the palette open");
  await box.dispatchEvent("compositionend");
  await shot(page, "ux-1-palette");
  // Ctrl+K again closes it and returns focus to the trigger.
  await page.keyboard.press("Control+k");
  await palette(page).waitFor({ state: "detached" });
  await page.waitForTimeout(100);
  assert((await focused(page)) === "快速跳转", `focus back on the trigger: ${await focused(page)}`);
  // Escape the same way, from an element inside a conversation.
  await page.keyboard.press("Control+k");
  await palette(page).waitFor();
  await page.keyboard.press("Escape");
  await palette(page).waitFor({ state: "detached" });
  await page.waitForTimeout(100);
  assert((await focused(page)) === "快速跳转", "Escape returns focus too");
  ok("Ctrl+K opens and closes 快速跳转; focus stays in it and returns; matches come before search; a narrowed list keeps a valid highlight; IME Enter opens nothing");

  // ------------------------------------------------------------ 2. opening; listing marks nothing
  assert((await newResults(json)).some((w) => w.work_item_id === wid), "the result is new");
  await page.keyboard.press("Control+k");
  await box.fill(`周报 ${STAMP}`);
  await highlighted(page, `周报 ${STAMP}`);
  await page.keyboard.press("Escape");
  assert((await newResults(json)).some((w) => w.work_item_id === wid), "listing it in the palette did not mark it seen");
  await page.keyboard.press("Control+k");
  await box.fill(`跳转乙 ${STAMP}`);
  await highlighted(page, `跳转乙 ${STAMP}`);
  await page.keyboard.press("Enter");
  await page.waitForFunction((h) => location.hash === h, `#/c/${conv2.id}`);
  await palette(page).waitFor({ state: "detached" });
  await page.locator(".conv-header h2", { hasText: `跳转乙 ${STAMP}` }).waitFor();
  // Not over another dialog: open the delete confirmation, Ctrl+K does nothing.
  await page.keyboard.press("Control+k");
  await box.fill(`设置`);
  await page.locator(".cmd-item", { hasText: "管家" }).click();
  await page.waitForFunction(() => location.hash === "#/settings/steward");
  await page.goto(`${BASE}/#/c/${conv2.id}`);
  await page.getByRole("button", { name: "会话操作" }).click();
  await page.getByRole("menuitem", { name: "删除会话" }).click();
  await page.getByRole("alertdialog").waitFor();
  await page.keyboard.press("Control+k");
  await page.waitForTimeout(150);
  assert((await palette(page).count()) === 0, "no palette over a confirmation");
  await page.keyboard.press("Escape");
  ok("Enter opens the highlighted conversation, a click opens settings; listing a new result leaves it new; nothing opens over a confirmation");

  // ------------------------------------------------------------ 3. copy: success only when it worked
  await page.goto(`${BASE}/#/c/${conv.id}`);
  const msg = page.locator(`.msg[data-msg-id="${note.id}"]`, { hasText: `资料 ${STAMP}` });
  await msg.hover();
  await msg.getByRole("button", { name: /复制消息 #\d+ 的文字/ }).click();
  await msg.getByRole("button", { name: /已复制消息/ }).waitFor();
  assert((await page.evaluate(() => navigator.clipboard.readText())) === `资料 ${STAMP}：第一行\n第二行`, "the message text, exactly");
  await page.evaluate(() => {
    navigator.clipboard.writeText = () => Promise.reject(new DOMException("denied", "NotAllowedError"));
  });
  await page.waitForTimeout(1900); // the ✓ goes back
  await msg.hover();
  await msg.getByRole("button", { name: /复制消息 #\d+ 的文字/ }).click();
  await page.getByRole("alert").filter({ hasText: "没能复制" }).waitFor();
  assert((await msg.getByRole("button", { name: /已复制消息/ }).count()) === 0, "no success shown after a refusal");
  // From the menu (the only way on touch screens): 编辑文字 first, 复制文字 next.
  await msg.getByRole("button", { name: /的更多操作/ }).click();
  const items = await page.getByRole("menuitem").allInnerTexts();
  assert(items[0] === "编辑文字" && items[1] === "复制文字", items.join(","));
  await page.keyboard.press("Escape");
  ok("copy writes exactly the message text and shows ✓ only after it succeeded; a refused clipboard says so; 复制文字 follows 编辑文字 in ⋯");

  // ------------------------------------------------------------ 4. new messages below the reader
  const long = await json("POST", "/api/conversations", { title: `长会话 ${STAMP}` });
  cleanup.convs.push(long.id);
  for (let i = 1; i <= 70; i++) await json("POST", `/api/conversations/${long.id}/messages`, { text: `第 ${i} 条 ${STAMP}\n` + "内容 ".repeat(20) });
  await page.goto(`${BASE}/#/c/${long.id}`);
  await page.locator(".msg", { hasText: `第 70 条 ${STAMP}` }).waitFor();
  const pill = page.locator(".scroll-bottom-btn");
  assert((await pill.count()) === 0, "no button at the bottom");
  const stream = page.locator(".stream");
  const geom = () => stream.evaluate((el) => [el.clientHeight, el.clientWidth].join("x"));
  const g0 = await geom();
  await stream.evaluate((el) => (el.scrollTop = el.scrollHeight / 3));
  await pill.waitFor();
  assert((await pill.innerText()).includes("回到底部"), await pill.innerText());
  assert((await geom()) === g0, "the button does not change the stream's size");
  const top0 = await stream.evaluate((el) => el.scrollTop);
  // Older history loads at the top: that is not new.
  await stream.evaluate((el) => (el.scrollTop = 0));
  await page.waitForTimeout(800);
  assert(!(await pill.innerText()).includes("条新消息"), "loading older history counts nothing");
  await stream.evaluate((el, t) => (el.scrollTop = t), top0);
  await json("POST", `/api/conversations/${long.id}/messages`, { text: `新到一 ${STAMP}` });
  await json("POST", `/api/conversations/${long.id}/messages`, { text: `新到二 ${STAMP}` });
  await page.locator(".msg", { hasText: `新到二 ${STAMP}` }).waitFor({ state: "attached", timeout: 15000 });
  await page.waitForFunction(() => document.querySelector(".scroll-bottom-btn")?.textContent.includes("2 条新消息"));
  // Hidden and shown again (an extra check), plus another poll cycle: still two.
  await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
  await page.waitForTimeout(6000);
  assert((await pill.innerText()).includes("2 条新消息"), `counted once: ${await pill.innerText()}`);
  assert((await pill.boundingBox()).y + 36 <= (await page.locator(".composer").boundingBox()).y, "above the composer");
  await shot(page, "ux-2-new-messages");
  await pill.click();
  await pill.waitFor({ state: "detached" });
  assert(await stream.evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight < 2), "at the bottom");
  // Another conversation starts from zero.
  await page.goto(`${BASE}/#/c/${conv.id}`);
  await msg.waitFor();
  assert((await pill.count()) === 0, "nothing carried over to another conversation");
  ok("回到底部 floats over the stream without resizing it; n 条新消息 counts each arrival once (not history, not repeated polls) and resets at the bottom and per conversation");

  // ------------------------------------------------------------ 5. Ctrl+Enter in a task box
  await page.goto(`${BASE}/#/c/${conv.id}/w/${wid}`);
  const panel = page.locator(".work-panel");
  await panel.getByRole("button", { name: /基于第 \d+ 轮继续…/ }).click();
  const ta = panel.getByLabel("后续要求");
  await ta.waitFor();
  await ta.fill("加一个总结");
  await ta.dispatchEvent("compositionstart");
  await ta.evaluate((el) => el.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", ctrlKey: true, bubbles: true, isComposing: true })));
  await page.waitForTimeout(400);
  assert((await ta.inputValue()) === "加一个总结", "not while composing");
  await ta.dispatchEvent("compositionend");
  // Two presses, each its own event as from a keyboard. The first submission may close the box
  // before the second arrives (then the second reaches nothing), so it is sent to the same element
  // instead of being looked up again.
  await ta.evaluate(async (el) => {
    const press = () => el.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", ctrlKey: true, bubbles: true, cancelable: true }));
    press();
    await new Promise((r) => setTimeout(r, 0));
    press();
  });
  await page.waitForFunction(() => !document.querySelector('.work-panel textarea[aria-label]')?.value);
  await page.waitForTimeout(500);
  const ov = await json("GET", `/api/work-items/${wid}`);
  assert(ov.instructions.filter((e) => e.text === "加一个总结").length === 1, "continued once");
  ok("Ctrl+Enter continues the task once, like the button; not during IME composition");

  // ------------------------------------------------------------ 6. phone and reduced motion
  const B = await session({ width: 390, height: 844 }, { reducedMotion: "reduce" });
  await B.page.goto(`${BASE}/#/`);
  await B.page.locator(".sidebar .new-conv-head").waitFor();
  assert(!(await B.page.getByRole("button", { name: "快速跳转" }).isVisible()), "touch screens hide the ⌘ button (a keyboard tool)");
  await B.page.keyboard.press("Control+k"); // e.g. a tablet with a keyboard
  await palette(B.page).waitFor();
  await B.page.getByRole("combobox").fill(`周报 ${STAMP} 一个很长很长的查询词用来检查是否会超出屏幕宽度`);
  const wide = await B.page.evaluate(() => Math.max(document.documentElement.scrollWidth, document.querySelector(".cmd-palette").getBoundingClientRect().right) - 390);
  assert(wide <= 1, `fits the phone (${wide}px wider)`);
  const anim = await palette(B.page).evaluate((el) => parseFloat(getComputedStyle(el).animationDuration));
  assert(anim < 0.01, `reduced motion: no pop-in (${anim}s)`);
  await shot(B.page, "ux-3-phone");
  await B.context.close();
  ok("on a 390px touch screen the ⌘ button is hidden; opened with Ctrl+K the palette fits; with reduced motion it appears without animation");

  console.log(`ALL ${step} CHECKS PASSED`);
} finally {
  for (const id of cleanup.convs) await A.json("DELETE", `/api/conversations/${id}`).catch(() => {});
  for (const id of cleanup.tokens) await A.json("DELETE", `/api/tokens/${id}`).catch(() => {});
  console.log(`cleanup: deleted ${cleanup.convs.length} test conversation(s), revoked ${cleanup.tokens.length} temporary token(s)`);
  await browser.close();
}
