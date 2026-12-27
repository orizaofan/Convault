// Settings: one scrolling surface with a centred column; every section loads at desktop and phone width;
// tokens are listed before the creation form, which is its own view; presets lead and the individual
// permissions fold away; permission and scope edits are independent; cancelling changes nothing; a failed
// or stale save keeps the draft; an increase is confirmed; Escape closes and focus returns; long names
// fit; active, revoked and (optionally, EXPIRED_ID) expired tokens read differently; no design-preview
// entry or route remains. Synthetic data only; cleans up.
//   BASE_URL=... ADMIN_PASSWORD=... [EXPIRED_ID=...] [SHOTS_DIR=...] node settings-e2e.mjs
import { chromium } from "playwright";
import crypto from "node:crypto";

/** Token rows open on click; details and editors live inside. */
async function openRow(row) {
  const b = row.locator(".token-row");
  if ((await b.getAttribute("aria-expanded")) !== "true") await b.click();
}


const BASE = process.env.BASE_URL ?? "http://127.0.0.1:8080";
const PASSWORD = process.env.ADMIN_PASSWORD;
const SHOTS = process.env.SHOTS_DIR;
const STAMP = "S" + crypto.randomBytes(3).toString("hex").toUpperCase();
let step = 0;
const ok = (msg) => console.log(`✓ ${++step}. ${msg}`);
function assert(c, msg) {
  if (!c) throw new Error(`ASSERTION FAILED: ${msg}`);
}
const shot = async (p, name) => SHOTS && p.screenshot({ path: `${SHOTS}/${name}.png` });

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
const overflow = (p) => p.evaluate(() => document.documentElement.scrollWidth - innerWidth);
const focusedName = (p) => p.evaluate(() => document.activeElement?.textContent?.trim() ?? "");
const SECTIONS = [["tokens", "智能体访问令牌"], ["steward", "管家"], ["staging", "导出暂存"], ["im", "IM 接入"], ["status", "系统状态"], ["account", "账户"]];

const cleanup = { convs: [], tokens: [] };
const A = await session({ width: 1440, height: 900 });
try {
  const { page, json } = A;
  const LONG = `一个名字非常非常长的会话标题用来检查换行和截断 ${STAMP} ${"很长".repeat(12)}`;
  const c1 = await json("POST", "/api/conversations", { title: `令牌设置甲 ${STAMP}` });
  const c2 = await json("POST", "/api/conversations", { title: LONG });
  cleanup.convs.push(c1.id, c2.id);
  const get = async (id) => (await json("GET", "/api/tokens")).items.find((t) => t.id === id);

  // ------------------------------------------------------------ 1. layout and every section
  for (const width of [1440, 1920]) {
    await page.setViewportSize({ width, height: 900 });
    await page.goto(`${BASE}/#/settings/tokens`);
    await page.locator(".settings-page-head").waitFor();
    const g = await page.evaluate(() => {
      const sc = document.querySelector(".settings-content").getBoundingClientRect();
      const col = document.querySelector(".settings-page").getBoundingClientRect();
      return { scRight: sc.right, colLeft: col.left - sc.left, colRight: sc.right - col.right, docScroll: document.scrollingElement.scrollHeight - innerHeight };
    });
    assert(Math.abs(g.scRight - width) <= 1, `the scrolling surface reaches the window edge at ${width}px (${g.scRight})`);
    assert(Math.abs(g.colLeft - g.colRight) <= 24, `the column is centred (${g.colLeft} / ${g.colRight})`);
    assert(g.docScroll <= 1, "the page itself does not scroll; the content area does");
  }
  await page.setViewportSize({ width: 1440, height: 900 });
  for (const [tab, label] of SECTIONS) {
    await page.goto(`${BASE}/#/settings/${tab}`);
    await page.locator(".settings-tabs a.active", { hasText: label }).waitFor();
    await page.locator(".settings-content > *").first().waitFor();
    assert((await overflow(page)) <= 1, `${tab}: no horizontal overflow`);
    assert((await page.locator(".settings-content").evaluate((el) => el.scrollTop)) === 0, `${tab} starts at the top`);
    await page.locator(".settings-content").evaluate((el) => (el.scrollTop = 600)); // the next section must not inherit this
  }
  ok("settings: one scrolling surface to the window edge with a centred column (1440 and 1920px); all six sections load");

  // ------------------------------------------------------------ 2. list first, creation as its own view
  await page.goto(`${BASE}/#/settings/tokens`);
  const createBtn = page.locator(".settings-page-head").getByRole("button", { name: "创建令牌" });
  await createBtn.waitFor();
  assert((await page.locator(".token-form").count()) === 0, "no form until asked for");
  await shot(page, "settings-1-list");
  await createBtn.click();
  const form = page.locator(".token-form");
  await form.waitFor();
  const NAME = `设置测试令牌 ${STAMP} ${"名字很长".repeat(8)}`;
  await form.getByPlaceholder("如 Codex 笔记本").fill(NAME);
  await form.locator("select").selectOption("90");
  // Since 2026-11-10 the form starts on 全部会话，私密的除外; this check is about choosing conversations.
  assert(await form.getByRole("radio", { name: /全部会话，私密的除外/ }).isChecked(), "starts on all but private");
  await form.getByRole("radio", { name: /只限选定的会话/ }).check();
  await form.getByRole("searchbox", { name: "筛选会话" }).fill(STAMP);
  await form.locator("label.check", { hasText: `令牌设置甲 ${STAMP}` }).locator("input").check();
  assert((await form.locator(".picker-count").innerText()).includes("已选 1 个"), "selected count");
  await form.getByRole("button", { name: "执行端" }).click();
  assert((await form.locator(".perm-explain").innerText()).includes("被指派任务"), "the preset is explained");
  await form.getByRole("button", { name: "只读 / 导出" }).click();
  assert(await form.locator("label.check", { hasText: `令牌设置甲 ${STAMP}` }).locator("input").isChecked(), "a preset change keeps the conversation choice");
  await form.locator("label.check", { hasText: `令牌设置甲 ${STAMP}` }).locator("input").uncheck();
  assert((await form.locator(".settings-block[aria-label='会话范围'] #token-scope-note").innerText()).includes("至少选择一个会话"), "empty selection explained for read-only");
  await form.getByRole("button", { name: "执行端" }).click();
  assert((await form.locator(".settings-block[aria-label='会话范围'] #token-scope-note").innerText()).includes("不是全部会话"), "empty selection explained for an executor, never 'everything'");
  await form.getByRole("button", { name: "只读 / 导出" }).click();
  await form.locator("label.check", { hasText: `令牌设置甲 ${STAMP}` }).locator("input").check();
  await form.locator(".perm-details > summary").click();
  assert((await form.getByRole("checkbox", { name: /读取/ }).isChecked()) && (await form.getByPlaceholder("如 Codex 笔记本").inputValue()) === NAME, "expanding keeps the draft");
  assert((await form.locator(".token-summary").innerText()).includes("1 个选中的会话") && (await form.locator(".token-summary").innerText()).includes("90 天后到期"), "summary before saving");
  // Escape leaves the form, focus returns to 创建令牌, the draft is kept.
  await form.getByPlaceholder("如 Codex 笔记本").focus();
  await page.keyboard.press("Escape");
  await form.waitFor({ state: "detached" });
  await page.waitForTimeout(100);
  assert((await focusedName(page)) === "创建令牌", "focus back on 创建令牌");
  await createBtn.click();
  assert((await form.getByPlaceholder("如 Codex 笔记本").inputValue()) === NAME && (await form.locator("select").inputValue()) === "90", "draft kept after Escape");
  // A failed save keeps everything.
  await page.route("**/api/tokens", (r) => (r.request().method() === "POST" ? r.fulfill({ status: 503, contentType: "application/json", body: '{"detail":"暂时不可用"}' }) : r.continue()), { times: 1 });
  await form.getByRole("button", { name: "创建令牌" }).click();
  await form.getByRole("alert").filter({ hasText: "未创建" }).waitFor();
  assert((await form.getByPlaceholder("如 Codex 笔记本").inputValue()) === NAME && (await form.locator("label.check", { hasText: `令牌设置甲 ${STAMP}` }).locator("input").isChecked()), "failed save keeps the draft");
  await shot(page, "settings-2-form");
  await form.getByRole("button", { name: "创建令牌" }).click();
  await page.locator(".bot-connect summary").click();
  await page.locator(".notice .copy-box").waitFor();
  const card = page.locator(".token-list [data-token-id]", { hasText: `设置测试令牌 ${STAMP}` });
  const tid = await card.getAttribute("data-token-id");
  cleanup.tokens.push(tid);
  const t0 = await get(tid);
  assert(t0.permissions.sort().join() === "export,read" && t0.conversations.map((c) => c.id).join() === c1.id, "created as chosen");
  assert((await overflow(page)) <= 1, "a long token name fits");
  ok("tokens come first; 创建令牌 opens its own view; presets explained, scope kept across presets, empty scope explained per permission; Escape returns focus and keeps the draft; a failed save keeps it; created as chosen");

  // ------------------------------------------------------------ 3. permissions and scope, independently
  await openRow(card);
  await card.getByRole("button", { name: "编辑权限" }).click();
  const pe = card.getByRole("group", { name: /的权限$/ });
  await pe.getByRole("button", { name: "记录员（Recorder）" }).click();
  await pe.getByRole("button", { name: "取消" }).click();
  assert((await get(tid)).permissions.sort().join() === "export,read", "cancel changes nothing");
  await page.waitForTimeout(100);
  assert((await focusedName(page)) === "编辑权限", "focus back on 编辑权限 after cancel");
  await card.getByRole("button", { name: "编辑权限" }).click();
  await pe.getByRole("button", { name: "记录员（Recorder）" }).click();
  await page.keyboard.press("Escape");
  await pe.waitFor({ state: "detached" });
  assert((await get(tid)).permissions.sort().join() === "export,read", "Escape changes nothing");
  // Increase: confirmed; declining the confirmation stores nothing.
  await card.getByRole("button", { name: "编辑权限" }).click();
  await pe.getByRole("button", { name: "记录员（Recorder）" }).click();
  await pe.getByRole("button", { name: "保存权限" }).click();
  const dlg = page.locator(".dialog[role=alertdialog]");
  await dlg.waitFor();
  assert((await dlg.innerText()).includes("新增：创建会话、追加消息、上传附件"), await dlg.innerText());
  await dlg.locator(".dialog-cancel").click();
  assert((await get(tid)).permissions.sort().join() === "export,read", "declined increase stores nothing");
  // Stale editor: changed meanwhile elsewhere, this save is refused and the draft stays.
  await json("PUT", `/api/tokens/${tid}/permissions`, { permissions: ["read", "export", "organize"], base_permissions: ["read", "export"] });
  await pe.getByRole("button", { name: "保存权限" }).click();
  await dlg.waitFor();
  await dlg.locator(".dialog-confirm").click();
  await dlg.locator(".dialog-error").waitFor();
  assert((await dlg.innerText()).includes("刚被修改过"), await dlg.innerText());
  await dlg.locator(".dialog-cancel").click();
  assert((await get(tid)).permissions.sort().join() === "export,organize,read", "the other change is kept, not overwritten");
  await pe.getByRole("button", { name: "取消" }).click();
  // Failed save of a removal keeps the editor and the draft.
  await card.getByRole("button", { name: "编辑权限" }).click();
  await pe.locator(".perm-details > summary").click();
  await pe.getByRole("checkbox", { name: /整理会话/ }).uncheck();
  await page.route(`**/api/tokens/${tid}/permissions`, (r) => r.fulfill({ status: 503, contentType: "application/json", body: '{"detail":"暂时不可用"}' }), { times: 1 });
  await pe.getByRole("button", { name: "保存权限" }).click();
  await pe.getByRole("alert").filter({ hasText: "未保存" }).waitFor();
  assert(!(await pe.getByRole("checkbox", { name: /整理会话/ }).isChecked()), "draft kept after a failed save");
  await pe.getByRole("button", { name: "保存权限" }).click();
  await pe.waitFor({ state: "detached" });
  const t1 = await get(tid);
  assert(t1.permissions.sort().join() === "export,read" && t1.conversations.map((c) => c.id).join() === c1.id && t1.prefix === t0.prefix, "permissions saved; scope and identity untouched");
  // Scope, separately.
  await card.getByRole("button", { name: "编辑范围" }).click();
  const se = card.getByRole("group", { name: /的会话范围$/ });
  await se.getByRole("searchbox", { name: "筛选会话" }).fill(STAMP);
  await se.locator("label.check", { hasText: LONG.slice(0, 20) }).locator("input").check();
  assert((await se.locator(".picker-count").innerText()).includes("已选 2 个"), "count follows");
  assert((await overflow(page)) <= 1, "a long conversation title fits in the picker");
  await shot(page, "settings-3-scope-editor");
  await se.getByRole("button", { name: "保存范围" }).click();
  await se.waitFor({ state: "detached" });
  const t2 = await get(tid);
  assert(t2.conversations.length === 2 && t2.permissions.sort().join() === "export,read", "scope saved; permissions untouched");
  ok("permission and scope editors are independent; cancel and Escape store nothing and return focus; increases are confirmed; a concurrent change is not overwritten; failed saves keep the draft");

  // ------------------------------------------------------------ 4. active, revoked, expired
  const gone = await json("POST", "/api/tokens", { name: `已吊销示例 ${STAMP}`, conversation_ids: [c1.id], permissions: ["read", "export"], expires_in_days: 1 });
  await json("DELETE", `/api/tokens/${gone.id}`);
  await page.reload();
  assert((await page.locator(".token-list [data-token-id='" + gone.id + "']").count()) === 0, "revoked tokens are not among the active ones");
  const fold = page.locator(".token-inactive");
  assert(!(await fold.evaluate((d) => d.open)), "revoked and expired fold away");
  await fold.locator("summary").click();
  const g = fold.locator(`[data-token-id="${gone.id}"]`);
  assert((await g.locator(".token-state").innerText()) === "已吊销", "revoked: labelled");
  await openRow(g);
  assert((await g.locator(".token-actions button").count()) === 0, "revoked: no token management actions");
  if (process.env.EXPIRED_ID) {
    const e = fold.locator(`[data-token-id="${process.env.EXPIRED_ID}"]`);
    assert((await e.locator(".token-state").innerText()) === "已过期", "expired: labelled");
    await openRow(e);
    assert((await e.locator(".token-actions button").count()) === 0, "expired: no token management actions");
  }
  const help = page.locator(".settings-page-head").getByRole("button", { name: "智能体与令牌 · 使用帮助" });
  await help.click();
  const guide = page.getByRole("dialog", { name: "使用帮助" });
  await guide.getByRole("heading", { name: "如何解读右侧活动状态" }).waitFor();
  assert((await guide.innerText()).includes("普通请求不计为轮询"), "help distinguishes ordinary activity from executor check-ins");
  await guide.getByRole("button", { name: "关闭", exact: true }).click();
  await guide.waitFor({ state: "hidden" });
  assert(await fold.evaluate(el => el.open), "the expanded token list stays open after reading help");
  ok(`active tokens first; revoked${process.env.EXPIRED_ID ? " and expired" : ""} ones folded, labelled and without actions; recent use is not polling`);

  // ------------------------------------------------------------ 5. phone
  const B = await session({ width: 390, height: 844 });
  for (const [tab] of SECTIONS) {
    await B.page.goto(`${BASE}/#/settings/${tab}`);
    await B.page.locator(".settings-content > *").first().waitFor();
    await B.page.waitForTimeout(300);
    assert((await overflow(B.page)) <= 1, `phone ${tab}: no horizontal overflow (${await overflow(B.page)})`);
  }
  await B.page.goto(`${BASE}/#/settings/tokens`);
  const pc = B.page.locator(`[data-token-id="${tid}"]`);
  await openRow(pc);
  await pc.getByRole("button", { name: "编辑范围" }).click();
  await pc.getByRole("group", { name: /的会话范围$/ }).waitFor();
  assert((await overflow(B.page)) <= 1, "phone: scope editor fits");
  await shot(B.page, "settings-4-phone");
  await B.page.locator(".settings-page-head").getByRole("button", { name: "创建令牌" }).click();
  assert((await overflow(B.page)) <= 1, "phone: creation view fits");
  await B.context.close();
  ok("390px: every section and the token editors and creation view fit without horizontal scrolling");

  // ------------------------------------------------------------ 6. the temporary preview is gone
  await page.goto(`${BASE}/#/`);
  await page.locator(".sidebar").waitFor();
  assert((await page.getByRole("link", { name: /设计预览/ }).count()) === 0, "no 设计预览 entry");
  const r = await page.request.get(`${BASE}/design-preview/`, { maxRedirects: 0 });
  assert(r.status() === 404, `/design-preview/ is not served (${r.status()})`);
  assert(!("design_preview" in (await json("GET", "/api/config"))), "no preview flag in the config");
  ok("the temporary design preview has no entry and its route answers 404");
  console.log(`ALL ${step} CHECKS PASSED`);
} finally {
  for (const id of cleanup.tokens) await A.json("DELETE", `/api/tokens/${id}`).catch(() => {});
  for (const id of cleanup.convs) await A.json("DELETE", `/api/conversations/${id}`).catch(() => {});
  console.log(`cleanup: deleted ${cleanup.convs.length} test conversation(s), revoked ${cleanup.tokens.length} test token(s)`);
  await browser.close();
}
