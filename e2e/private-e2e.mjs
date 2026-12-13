// 私密会话 and the "all but private" token scope (2026-11-10).
// - 创建令牌 defaults to 全部会话，私密的除外; such a token reaches conversations created later.
// - ⋯ › 设为私密 lists the agents granted the conversation one by one (checked to be withdrawn); after it,
//   broad tokens and withdrawn ones get "not found"; a lock shows in the header and the list.
// - The panel grants a private conversation to a token with write permissions, naming them first.
// - Settings: an existing "selected" token is listed as such and switched with 改为全部会话 (confirmed,
//   naming the reach and the write permissions); 取消私密 opens the conversation to broad tokens again.
// Synthetic data; cleans up.   BASE_URL=... ADMIN_PASSWORD=... [SHOTS_DIR=...] node private-e2e.mjs
import { chromium } from "playwright";
import crypto from "node:crypto";

const BASE = process.env.BASE_URL ?? "http://127.0.0.1:8080";
const PASSWORD = process.env.ADMIN_PASSWORD;
const SHOTS = process.env.SHOTS_DIR;
const STAMP = "P" + crypto.randomBytes(3).toString("hex").toUpperCase();
let step = 0;
const ok = (msg) => console.log(`✓ ${++step}. ${msg}`);
function assert(c, msg) {
  if (!c) throw new Error(`ASSERTION FAILED: ${msg}`);
}
const shot = async (p, name) => SHOTS && p.screenshot({ path: `${SHOTS}/${name}.png` });
const RECORDER = ["read", "export", "create_conversations", "append_messages", "upload_attachments"];

// What a token sees: the REST status of one conversation (never prints the token).
async function reach(token, cid) {
  const r = await fetch(`${BASE}/api/conversations/${cid}`, { headers: { Authorization: `Bearer ${token}` } });
  return r.status;
}

const browser = await chromium.launch();
async function session(viewport) {
  const phone = viewport.width < 500;
  const context = await browser.newContext({ viewport, locale: "zh-CN", isMobile: phone, hasTouch: phone });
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
const A = await session({ width: 1360, height: 900 });
try {
  const { page, json } = A;
  const conv = await json("POST", "/api/conversations", { title: `私密检查 ${STAMP}` });
  cleanup.convs.push(conv.id);
  const picked = await json("POST", "/api/tokens", { name: `单独授权 ${STAMP} (temporary)`, conversation_ids: [conv.id], expires_in_days: 1 });
  const writer = await json("POST", "/api/tokens", { name: `旧书记员 ${STAMP} (temporary)`, conversation_ids: [conv.id], permissions: RECORDER, expires_in_days: 1 });
  cleanup.tokens.push(picked.id, writer.id);

  // ------------------------------------------------------------ 1. 创建令牌 defaults to all but private
  await page.goto(`${BASE}/#/settings/tokens`);
  await page.getByRole("button", { name: "创建令牌" }).first().click();
  const all = page.getByRole("radio", { name: /全部会话，私密的除外/ });
  assert(await all.isChecked(), "the form starts on 全部会话，私密的除外");
  assert(!(await page.locator(".token-form .picker-list, .token-form [aria-label='选择会话']").count()), "no conversation picker until 只限选定 is chosen");
  await page.getByPlaceholder("如 Codex 笔记本").fill(`全部令牌 ${STAMP} (temporary)`);
  await shot(page, "private-1-create");
  await page.getByRole("button", { name: "创建令牌" }).last().click();
  await page.locator(".bot-connect summary").click();
  const box = page.locator(".notice .copy-box");
  await box.waitFor();
  const broadToken = (await box.innerText()).trim();
  const broadRow = (await json("GET", "/api/tokens")).items.find((t) => t.name === `全部令牌 ${STAMP} (temporary)`);
  cleanup.tokens.push(broadRow.id);
  assert(broadRow.all_but_private && broadRow.conversations.length === 0, "created with scope all_but_private");
  const later = await json("POST", "/api/conversations", { title: `之后新建 ${STAMP}` });
  cleanup.convs.push(later.id);
  assert((await reach(broadToken, later.id)) === 200 && (await reach(broadToken, conv.id)) === 200, "reaches old and new conversations");
  ok("创建令牌 defaults to 全部会话，私密的除外; the token reaches a conversation created afterwards");

  // ------------------------------------------------------------ 2. 设为私密
  await page.goto(`${BASE}/#/c/${conv.id}`);
  await page.locator(".conv-header h2", { hasText: `私密检查 ${STAMP}` }).waitFor();
  await page.getByRole("button", { name: "会话操作" }).click();
  await page.getByRole("menuitem", { name: "设为私密" }).click();
  const dlg = page.getByRole("alertdialog");
  await dlg.getByText("已单独授权这个会话的智能体").waitFor();
  const boxes = dlg.getByRole("checkbox");
  assert((await boxes.count()) === 2, `the two granted tokens are listed: ${await boxes.count()}`);
  await dlg.getByRole("checkbox", { name: new RegExp(`旧书记员 ${STAMP}`) }).uncheck(); // keep this one
  await shot(page, "private-2-dialog");
  await dlg.getByRole("button", { name: "设为私密" }).click();
  await dlg.waitFor({ state: "detached" });
  await page.getByText(`已设为私密。仍可访问的智能体：「旧书记员 ${STAMP} (temporary)」`).waitFor();
  await page.locator(".conv-header .private-mark").waitFor();
  await page.locator(".conv-item", { hasText: `私密检查 ${STAMP}` }).locator(".conv-private").waitFor();
  assert((await reach(broadToken, conv.id)) === 404, "the broad token no longer reaches it");
  assert((await reach(picked.token, conv.id)) === 404, "the withdrawn token no longer reaches it");
  assert((await reach(writer.token, conv.id)) === 200, "the token left unchecked keeps it");
  assert((await reach(broadToken, later.id)) === 200, "other conversations are unaffected");
  ok("设为私密 lists the granted agents (checked to withdraw); broad and withdrawn tokens lose it, the unchecked one keeps it; lock in header and list");

  // ------------------------------------------------------------ 3. the panel grants a writer to a private conversation
  const W2 = await json("POST", "/api/tokens", { name: `新书记员 ${STAMP} (temporary)`, conversation_ids: [], permissions: RECORDER, scope: "all_but_private", expires_in_days: 1 });
  cleanup.tokens.push(W2.id);
  await page.getByRole("button", { name: "导出 / 智能体" }).click();
  const panel = page.locator(".side-panel");
  await panel.getByText("这是私密会话：只有在这里单独授权的智能体能访问。").waitFor();
  await panel.getByLabel("选择令牌").selectOption(W2.id);
  await panel.getByRole("button", { name: "授权给智能体" }).click();
  const note = panel.locator(".confirm-box .write-note");
  await note.waitFor();
  assert(/追加消息/.test(await note.innerText()) && /上传附件/.test(await note.innerText()), `write permissions named: ${await note.innerText()}`);
  await shot(page, "private-3-grant-writer");
  await panel.getByRole("button", { name: "确认授权" }).click();
  await panel.getByText(`已授权令牌「新书记员 ${STAMP} (temporary)」访问此会话。`).waitFor();
  assert((await reach(W2.token, conv.id)) === 200, "granted one by one, it reaches the private conversation");
  await panel.getByRole("button", { name: "关闭" }).click();
  ok("the panel grants a token with write permissions to a private conversation, naming them first");

  // ------------------------------------------------------------ 4. Settings: switch an old token
  await page.goto(`${BASE}/#/settings/tokens`);
  const row = page.locator(`[data-token-id="${writer.id}"]`);
  await row.locator(".token-row", { hasText: `旧书记员 ${STAMP}` }).waitFor();
  assert(/\d+ 个会话/.test(await row.locator(".token-role").innerText()), "current selected scope shown for this token");
  await row.locator(".token-row").click();
  await row.getByRole("button", { name: "改为全部会话" }).click();
  const sw = page.getByRole("alertdialog");
  await sw.getByText(/所有未设为私密的会话（目前 \d+ 个）/).waitFor();
  assert(/追加消息/.test(await sw.innerText()), "the write permissions are named");
  await shot(page, "private-4-switch");
  await sw.getByRole("button", { name: "改为全部会话" }).click();
  await sw.waitFor({ state: "detached" });
  await row.locator(".token-role", { hasText: "全部会话，私密的除外" }).waitFor();
  assert((await reach(writer.token, later.id)) === 200, "after the switch it reaches other conversations");
  assert((await reach(writer.token, conv.id)) === 200, "and keeps its explicit grant to the private one");
  ok("Settings names the selected-only tokens; 改为全部会话 is confirmed with the reach and write permissions, then applies");

  // ------------------------------------------------------------ 5. 取消私密
  await page.goto(`${BASE}/#/c/${conv.id}`);
  await page.getByRole("button", { name: "会话操作" }).click();
  await page.getByRole("menuitem", { name: "取消私密" }).click();
  await page.getByRole("alertdialog").getByRole("button", { name: "取消私密" }).click();
  await page.locator(".conv-header .private-mark").waitFor({ state: "detached" });
  assert((await reach(broadToken, conv.id)) === 200, "broad tokens reach it again");
  assert((await reach(picked.token, conv.id)) === 404, "a withdrawn grant does not come back");
  ok("取消私密 opens it to broad tokens again; withdrawn grants stay withdrawn");

  // ------------------------------------------------------------ 6. phone
  const P = await session({ width: 390, height: 844 });
  await P.page.goto(`${BASE}/#/c/${conv.id}`);
  await P.page.getByRole("button", { name: "会话操作" }).click();
  await P.page.getByRole("menuitem", { name: "设为私密" }).click();
  const pd = P.page.getByRole("alertdialog");
  await pd.waitFor();
  assert((await P.page.evaluate(() => document.documentElement.scrollWidth - innerWidth)) <= 1, "phone: the dialog fits");
  await shot(P.page, "private-5-phone");
  await pd.getByRole("button", { name: "取消" }).click();
  await P.context.close();
  ok("phone: the 设为私密 dialog fits at 390 px");
  console.log(`ALL ${step} CHECKS PASSED`);
} finally {
  for (const id of cleanup.convs) await A.json("DELETE", `/api/conversations/${id}`).catch(() => {});
  for (const id of cleanup.tokens) await A.json("DELETE", `/api/tokens/${id}`).catch(() => {});
  console.log(`cleanup: deleted ${cleanup.convs.length} test conversation(s), revoked ${cleanup.tokens.length} temporary token(s)`);
  await browser.close();
}
