// 新建会话 from everywhere, and the account menu (Claude-app style) that holds settings and 退出登录.
// - The sidebar row, the empty page, a conversation's ⋯ menu and 快速跳转 all reach #/new; the name can
//   be prefilled from the palette; Escape / 取消 return to the page it came from; creating opens the new
//   conversation with the message box focused. On a phone the same works from inside a conversation.
// - The account row opens a menu above it (keyboard: arrows, Escape returns focus); its links work;
//   signing out asks first only when a draft would be lost, and ends only this browser's session.
// Synthetic data; cleans up.   BASE_URL=... ADMIN_PASSWORD=... [SHOTS_DIR=...] node new-conversation-e2e.mjs
import { chromium } from "playwright";
import crypto from "node:crypto";

const BASE = process.env.BASE_URL ?? "http://127.0.0.1:8080";
const PASSWORD = process.env.ADMIN_PASSWORD;
const SHOTS = process.env.SHOTS_DIR;
const STAMP = "N" + crypto.randomBytes(3).toString("hex").toUpperCase();
let step = 0;
const ok = (msg) => console.log(`✓ ${++step}. ${msg}`);
function assert(c, msg) {
  if (!c) throw new Error(`ASSERTION FAILED: ${msg}`);
}
const shot = async (p, name) => SHOTS && p.screenshot({ path: `${SHOTS}/${name}.png` });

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
const focusedLabel = (page) => page.evaluate(() => document.activeElement?.getAttribute("aria-label") ?? document.activeElement?.textContent ?? "");
const hash = (page) => page.evaluate(() => location.hash);

const A = await session({ width: 1440, height: 900 });
const { page, json } = A;
const made = [];
try {
  // ------------------------------------------------------------ 1. empty page and sidebar row
  await page.goto(`${BASE}/#/`);
  const homeBtn = page.locator(".main").getByRole("link", { name: "新建会话" }); // the welcome page or 继续工作
  await homeBtn.waitFor();
  const base = await json("POST", "/api/conversations", { title: `起点 ${STAMP}` });
  made.push(base.id);
  await page.goto(`${BASE}/#/c/${base.id}`);
  await page.locator(".conv-header h2", { hasText: `起点 ${STAMP}` }).waitFor();
  await page.locator(".sidebar").getByRole("button", { name: "新建会话" }).click();
  const name = page.getByLabel("新会话名称");
  await name.waitFor();
  assert((await focusedLabel(page)) === "新会话名称", "the name box takes focus");
  assert((await page.getByRole("button", { name: "创建" }).isDisabled()), "创建 needs a name");
  await page.keyboard.press("Escape");
  await page.locator(".conv-header h2", { hasText: `起点 ${STAMP}` }).waitFor();
  assert((await hash(page)) === `#/c/${base.id}`, "Escape returns to the conversation it came from");
  await homeBtn.count(); // (not shown while a conversation is open)
  await page.locator(".sidebar").getByRole("button", { name: "新建会话" }).click();
  await name.fill(`新会话 ${STAMP}`);
  await shot(page, "new-1-page");
  await name.press("Enter");
  await page.locator(".conv-header h2", { hasText: `新会话 ${STAMP}` }).waitFor();
  const created = (await hash(page)).split("#/c/")[1];
  made.push(created);
  await page.waitForFunction(() => document.activeElement?.getAttribute("aria-label") === "消息内容", null, { timeout: 3000 });
  await page.locator(".conv-list .conv-item", { hasText: `新会话 ${STAMP}` }).waitFor();
  ok("empty page links to 新建会话; the sidebar row opens it with the name focused; Escape returns to the previous conversation; Enter creates and focuses the message box");

  // ------------------------------------------------------------ 2. from a conversation's ⋯ menu, keyboard only
  await page.getByRole("button", { name: "会话操作" }).click();
  assert((await focusedLabel(page)).trim() === "新建会话", "新建会话 is the first menu item and takes focus");
  await page.keyboard.press("Enter");
  await name.waitFor();
  await page.keyboard.type(`菜单新建 ${STAMP}`);
  await page.keyboard.press("Enter");
  await page.locator(".conv-header h2", { hasText: `菜单新建 ${STAMP}` }).waitFor();
  made.push((await hash(page)).split("#/c/")[1]);
  ok("⋯ › 新建会话 works with the keyboard alone (open menu, Enter, type, Enter)");

  // ------------------------------------------------------------ 3. 快速跳转
  await page.keyboard.press("Control+k");
  await page.locator(".cmd-palette").waitFor();
  await page.keyboard.type(`起点 ${STAMP}`);
  await page.locator(".cmd-item", { hasText: `新建会话「起点 ${STAMP}」` }).waitFor();
  await page.locator(".cmd-item .cmd-item-title", { hasText: new RegExp(`^起点 ${STAMP}$`) }).waitFor(); // the match loads a moment later
  const firstSel = await page.locator('.cmd-item[aria-selected="true"] .cmd-item-title').innerText();
  const groups = await page.locator('.cmd-list [role="group"]').evaluateAll((gs) => gs.map((g) => g.getAttribute("aria-labelledby")));
  assert(groups.at(-2) === "cmd-g-搜索" && groups.at(-1) === "cmd-g-新建", `search before 新建: ${groups}`);
  assert(firstSel === `起点 ${STAMP}`, `Enter still opens the matching conversation first: ${firstSel}`);
  await page.locator(".cmd-item", { hasText: `新建会话「起点 ${STAMP}」` }).click();
  await name.waitFor();
  assert((await name.inputValue()) === `起点 ${STAMP}`, "the typed text becomes the name");
  await page.getByRole("link", { name: "取消" }).click();
  await page.locator(".conv-header h2", { hasText: `菜单新建 ${STAMP}` }).waitFor();
  ok("快速跳转 offers 新建会话「…」 after matches and search, prefilled; 取消 returns without creating");

  // ------------------------------------------------------------ 4. account menu
  const acct = page.locator(".sidebar .account-row");
  await acct.click();
  const menu = page.getByRole("menu", { name: /^账户：/ });
  await menu.waitFor();
  const items = (await menu.getByRole("menuitem").allInnerTexts()).map((s) => s.trim());
  assert(
    items.length === 7 &&
      items[0] === "全部文件" &&
      /^已归档的会话/.test(items[1]) &&
      JSON.stringify(items.slice(2)) === JSON.stringify(["外观与角色", "设置与智能体接入", "账户与密码", "English", "退出登录"]),
    `items: ${items}`,
  );
  const mb = await menu.boundingBox();
  const ab = await acct.boundingBox();
  assert(mb.y + mb.height <= ab.y + 1 && mb.y >= 0, "the menu opens above the row, on screen");
  await shot(page, "new-2-account-menu");
  await page.keyboard.press("ArrowDown");
  assert(/^已归档的会话/.test((await focusedLabel(page)).trim()), "arrow keys move in the menu");
  await page.keyboard.press("Escape");
  await menu.waitFor({ state: "detached" });
  assert(((await focusedLabel(page)) ?? "").startsWith("账户："), "Escape returns focus to the account row");
  await acct.click();
  await menu.getByRole("menuitem", { name: "设置与智能体接入" }).click();
  await page.waitForFunction(() => location.hash === "#/settings/tokens");
  await page.getByRole("link", { name: "返回会话", exact: true }).click();
  await acct.click();
  await menu.getByRole("menuitem", { name: "账户与密码" }).click();
  await page.waitForFunction(() => location.hash === "#/settings/account");
  ok("account row: menu above it with 设置与智能体接入 / 账户与密码 / 退出登录; arrows and Escape work; links open the settings pages");

  // ------------------------------------------------------------ 5. signing out (a second browser session)
  const B = await session({ width: 1280, height: 800 });
  await B.page.goto(`${BASE}/#/c/${base.id}`);
  const box = B.page.getByLabel("消息内容");
  await box.fill("还没发出的草稿");
  await B.page.locator(".account-row").click();
  await B.page.getByRole("menuitem", { name: "退出登录" }).click();
  const dlg = B.page.getByRole("alertdialog");
  await dlg.getByText("还有未发送的内容").waitFor();
  await dlg.getByRole("button", { name: "取消" }).click();
  assert((await box.inputValue()) === "还没发出的草稿" && (await B.page.locator(".sidebar").count()) === 1, "cancel keeps the draft and the session");
  await box.fill("");
  await B.page.locator(".account-row").click();
  await B.page.getByRole("menuitem", { name: "退出登录" }).click();
  await B.page.getByLabel("密码").waitFor();
  assert((await B.page.getByRole("alertdialog").count()) === 0, "no question without a draft");
  await B.context.close();
  await page.reload();
  await page.getByRole("link", { name: "返回会话", exact: true }).click();
  await page.locator(".sidebar").waitFor();
  assert((await json("GET", "/api/auth/me")).username, "the other browser is still signed in");
  ok("退出登录 asks first only when a draft would be lost; it ends this session only");

  // ------------------------------------------------------------ 6. phone: inside a conversation, and the list
  const P = await session({ width: 390, height: 844 });
  await P.page.goto(`${BASE}/#/c/${base.id}`);
  await P.page.locator(".conv-header").waitFor();
  await P.page.getByRole("button", { name: "会话操作" }).click();
  await P.page.getByRole("menuitem", { name: "新建会话" }).click();
  await P.page.getByLabel("新会话名称").fill(`手机新建 ${STAMP}`);
  assert((await P.page.evaluate(() => document.documentElement.scrollWidth - innerWidth)) <= 1, "phone: the page fits");
  await shot(P.page, "new-3-phone");
  await P.page.getByRole("button", { name: "创建" }).click();
  await P.page.locator(".conv-header h2", { hasText: `手机新建 ${STAMP}` }).waitFor();
  made.push((await P.page.evaluate(() => location.hash)).split("#/c/")[1]);
  await P.page.getByRole("link", { name: "返回会话列表" }).click();
  const head = P.page.locator(".sidebar-head").getByRole("button", { name: "新建会话" });
  await head.waitFor();
  const nb = await head.boundingBox();
  assert(nb.height >= 40 && nb.width >= 40, `phone: 新建会话 is a header button (${Math.round(nb.width)}×${Math.round(nb.height)})`);
  assert(!(await P.page.locator(".sidebar .new-conv-btn").isVisible()), "phone: no separate 新建会话 row");
  assert((await P.page.locator(".account-sub").count()) <= 1 && !(await P.page.getByText("设置 · 账户 · 退出登录").count()), "phone: the account row is one name, no hint line");
  await shot(P.page, "new-4-phone-list");
  await head.click();
  await P.page.getByLabel("新会话名称").waitFor();
  await P.context.close();
  ok("phone: ⋯ › 新建会话 from inside a conversation, without going back; the list header has a 新建会话 button and a one-line account row");
  console.log(`ALL ${step} CHECKS PASSED`);
} finally {
  for (const id of made) await json("DELETE", `/api/conversations/${id}`).catch(() => {});
  console.log(`cleanup: deleted ${made.length} test conversation(s)`);
  await browser.close();
}
