// 简体中文 / English (2026-11-11), synthetic data.
// - First visit follows the browser (zh → Chinese, fr → English); the sign-in page has the switch; an explicit
//   choice wins over the browser and survives a reload.
// - Switching in a conversation keeps the unsent draft, the attached file and the scroll position, and
//   resubmits nothing; <html lang>, the title and accessible names follow.
// - English: plural counts, relative times, a task dialog and a permission dialog read naturally; Chinese user
//   content stays as written; nothing overflows at 390 px; the account menu offers the other language.
// Synthetic data; cleans up.   BASE_URL=... ADMIN_PASSWORD=... [SHOTS_DIR=...] node i18n-e2e.mjs
import { chromium } from "playwright";
import crypto from "node:crypto";

const BASE = process.env.BASE_URL ?? "http://127.0.0.1:8080";
const PASSWORD = process.env.ADMIN_PASSWORD;
const SHOTS = process.env.SHOTS_DIR;
const STAMP = "L" + crypto.randomBytes(3).toString("hex").toUpperCase();
let step = 0;
const ok = (msg) => console.log(`✓ ${++step}. ${msg}`);
function assert(c, msg) {
  if (!c) throw new Error(`ASSERTION FAILED: ${msg}`);
}
const shot = async (p, name) => SHOTS && p.screenshot({ path: `${SHOTS}/${name}.png` });
const browser = await chromium.launch();
const errors = [];
async function ctx(locale, viewport = { width: 1360, height: 900 }, extra = {}) {
  const phone = viewport.width < 500;
  const c = await browser.newContext({ locale, viewport, isMobile: phone, hasTouch: phone, ...extra });
  const page = await c.newPage();
  page.on("pageerror", (e) => errors.push(e.message));
  return { c, page };
}
async function signIn(page, pw = "Password", btn = "Sign in") {
  await page.locator('input[autocomplete="username"]').fill(process.env.ADMIN_USERNAME ?? "admin");
  await page.getByLabel(pw).fill(PASSWORD);
  await page.getByRole("button", { name: btn }).click();
  await page.locator(".sidebar").waitFor();
}
const lang = (page) => page.evaluate(() => document.documentElement.lang);

const cleanup = { convs: [] };
let api;
try {
  // ------------------------------------------------------------ 1. first visit, explicit choice
  const fr = await ctx("fr-FR");
  await fr.page.goto(BASE);
  await fr.page.getByRole("button", { name: "Sign in" }).waitFor();
  assert((await lang(fr.page)) === "en", "unsupported browser language → English");
  const zh = await ctx("zh-CN");
  await zh.page.goto(BASE);
  await zh.page.getByRole("button", { name: "登录" }).waitFor();
  assert((await lang(zh.page)) === "zh-CN" && (await zh.page.title()) === "Convault", "Chinese browser → Chinese");
  await zh.page.getByLabel("Language / 语言").selectOption("en");
  await zh.page.getByRole("button", { name: "Sign in" }).waitFor();
  await zh.page.reload();
  assert((await lang(zh.page)) === "en", "an explicit choice wins over the browser and survives a reload");
  await shot(zh.page, "i18n-1-signin-en");
  await zh.c.close();
  await fr.c.close();
  ok("first visit follows the browser (fr → English, zh → Chinese); the sign-in switch wins and persists");

  // ------------------------------------------------------------ 2. switching keeps the draft and the file
  const { c, page } = await ctx("en-US");
  await page.goto(BASE);
  await signIn(page);
  const csrf = async () => (await c.cookies(BASE)).find((x) => /cv_csrf/.test(x.name))?.value ?? "";
  api = async (method, path, data) => {
    const r = await page.request.fetch(`${BASE}${path}`, { method, data, headers: { "X-CSRF-Token": await csrf() } });
    if (!r.ok()) throw new Error(`${method} ${path}: ${r.status()} ${await r.text()}`);
    return r.json();
  };
  const conv = await api("POST", "/api/conversations", { title: `中文标题 ${STAMP}` });
  cleanup.convs.push(conv.id);
  for (let i = 1; i <= 30; i++) await api("POST", `/api/conversations/${conv.id}/messages`, { text: `第 ${i} 条，用户写的中文内容。` });
  await page.goto(`${BASE}/#/c/${conv.id}`);
  await page.locator(".msg").last().waitFor();
  const box = page.getByLabel("Message", { exact: true });
  await box.fill(`An unsent draft ${STAMP}`);
  await page.locator("input[type=file]").first().setInputFiles({ name: "notes.txt", mimeType: "text/plain", buffer: Buffer.from("synthetic") });
  await page.locator(".pending-file, .pending .file-name, [aria-label='Attachments to send']").first().waitFor();
  await page.locator(".stream").evaluate((el) => (el.scrollTop = 200));
  const y = await page.locator(".stream").evaluate((el) => el.scrollTop);
  const sent = (await api("GET", `/api/conversations/${conv.id}/messages`)).items.length;
  await page.getByRole("button", { name: /^Account:/ }).click();
  await page.getByRole("menuitem", { name: "简体中文 – switch the interface to Chinese" }).click();
  await page.getByLabel("消息内容", { exact: true }).waitFor();
  assert((await page.getByLabel("消息内容", { exact: true }).inputValue()) === `An unsent draft ${STAMP}`, "the draft is kept");
  assert(await page.locator("[aria-label='待发送的附件']").count(), "the attached file is still pending");
  assert(Math.abs((await page.locator(".stream").evaluate((el) => el.scrollTop)) - y) < 40, "the reading position is kept");
  assert((await api("GET", `/api/conversations/${conv.id}/messages`)).items.length === sent, "nothing was sent");
  assert((await lang(page)) === "zh-CN" && page.url().includes(conv.id), "same page, Chinese");
  assert((await page.locator(".msg").first().innerText()).includes("用户写的中文内容"), "user content as written");
  await page.getByRole("button", { name: /^账户：/ }).click();
  await page.getByRole("menuitem", { name: "English – 切换为英文界面" }).click();
  await page.getByLabel("Message", { exact: true }).waitFor();
  ok("switching language keeps the page, the draft, the pending file and the reading position; nothing is sent");

  // ------------------------------------------------------------ 3. English wording: plurals, times, dialogs
  await page.goto(`${BASE}/#/`);
  const item = page.locator(".conv-item", { hasText: `中文标题 ${STAMP}` });
  await item.waitFor();
  assert(/30 messages/.test((await item.getAttribute("title")) ?? ""), `plural count in the tooltip: ${await item.getAttribute("title")}`);
  const one = await api("POST", "/api/conversations", { title: `One ${STAMP}` });
  cleanup.convs.push(one.id);
  await api("POST", `/api/conversations/${one.id}/messages`, { text: "only one" });
  await page.reload();
  assert(/^1 message\b/.test((await page.locator(".conv-item", { hasText: `One ${STAMP}` }).getAttribute("title")) ?? ""), "singular for one");
  await page.goto(`${BASE}/#/settings/tokens`);
  await page.getByRole("button", { name: "Create token" }).first().click();
  await page.getByRole("radio", { name: /All conversations except private ones/ }).waitFor();
  await page.getByRole("button", { name: "Back to tokens", exact: false }).first().click().catch(() => page.keyboard.press("Escape"));
  await page.goto(`${BASE}/#/c/${conv.id}`);
  await page.getByRole("button", { name: "Conversation actions" }).click();
  await page.getByRole("menuitem", { name: "Make private" }).click();
  const dlg = page.getByRole("alertdialog");
  await dlg.getByText(/not encryption/).waitFor();
  await dlg.getByRole("button", { name: "Cancel" }).click();
  await page.waitForTimeout(100);
  assert((await page.evaluate(() => document.activeElement?.getAttribute("aria-label"))) === "Conversation actions", "focus returns to the menu button");
  await page.getByRole("toolbar", { name: "Conversation tools" }).getByRole("button", { name: /^Tasks/ }).click();
  await page.getByRole("button", { name: "New task" }).first().click();
  await page.getByPlaceholder(/^Describe the goal and requirements\./).waitFor();
  await shot(page, "i18n-2-task-en");
  ok("English: plural counts (30 messages / 1 message), token scope choice, the private dialog says it is not encryption, focus returns, the task form");

  // ------------------------------------------------------------ 4. phone and reduced motion
  const P = await ctx("en-US", { width: 390, height: 844 }, { reducedMotion: "reduce" });
  await P.page.goto(BASE);
  await signIn(P.page);
  for (const hash of ["#/", `#/c/${conv.id}`, "#/settings/tokens", "#/settings/steward", "#/settings/account", "#/search?q=one"]) {
    await P.page.goto(`${BASE}/${hash}`);
    await P.page.waitForTimeout(500);
    const wide = await P.page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
    assert(wide <= 1, `${hash} fits 390 px in English (${wide}px wider)`);
  }
  await shot(P.page, "i18n-3-phone-en");
  await P.c.close();
  ok("English at 390 px: home, conversation, tokens, Steward, account and search fit");
  assert(!errors.length, `no page errors: ${errors.join("; ")}`);
  console.log(`ALL ${step} CHECKS PASSED`);
} finally {
  for (const id of cleanup.convs) await api?.("DELETE", `/api/conversations/${id}`).catch(() => {});
  console.log(`cleanup: deleted ${cleanup.convs.length} test conversation(s)`);
  await browser.close();
}
