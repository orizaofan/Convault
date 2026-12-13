// 2026-11-11: 修改有效期 on a token, and search / list filtering that folds width and script.
// - A token's details offer 修改有效期: from today, 7–365 days; Escape cancels and focus returns; saving
//   changes only the expiry (permissions and scope stay).
// - Search finds simplified text with a traditional query and half-width text with a full-width one,
//   highlighting the stored form; the sidebar filter folds the same way.
// Synthetic data; cleans up.   BASE_URL=... ADMIN_PASSWORD=... [SHOTS_DIR=...] node expiry-search-e2e.mjs
import { chromium } from "playwright";
import crypto from "node:crypto";

const BASE = process.env.BASE_URL ?? "http://127.0.0.1:8080";
const PASSWORD = process.env.ADMIN_PASSWORD;
const SHOTS = process.env.SHOTS_DIR;
const STAMP = "E" + crypto.randomBytes(3).toString("hex").toUpperCase();
let step = 0;
const ok = (msg) => console.log(`✓ ${++step}. ${msg}`);
function assert(c, msg) {
  if (!c) throw new Error(`ASSERTION FAILED: ${msg}`);
}
const shot = async (p, name) => SHOTS && p.screenshot({ path: `${SHOTS}/${name}.png` });

const browser = await chromium.launch();
const context = await browser.newContext({ viewport: { width: 1360, height: 900 }, locale: "zh-CN" });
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
const focused = () => page.evaluate(() => document.activeElement?.textContent?.trim() ?? "");

const cleanup = { convs: [], tokens: [] };
try {
  const conv = await json("POST", "/api/conversations", { title: `專案資料ＡＢＣ123 ${STAMP}` });
  cleanup.convs.push(conv.id);
  await json("POST", `/api/conversations/${conv.id}/messages`, { text: `型号ＡＢＣ${STAMP.slice(1)} 的资料库说明` }); // mixed width within one word (the regression case)
  const tok = await json("POST", "/api/tokens", { name: `有效期 ${STAMP} (temporary)`, conversation_ids: [conv.id], expires_in_days: 7 });
  cleanup.tokens.push(tok.id);

  // ------------------------------------------------------------ 1. 修改有效期
  await page.goto(`${BASE}/#/settings/tokens`);
  const row = page.locator(`[data-token-id="${tok.id}"]`);
  await row.locator(".token-row").click();
  await row.getByRole("button", { name: "修改有效期" }).click();
  const ed = row.getByRole("group", { name: /修改令牌「.*」的有效期/ });
  await ed.waitFor();
  await page.keyboard.press("Escape");
  await ed.waitFor({ state: "detached" });
  await page.waitForTimeout(100);
  assert((await focused()) === "修改有效期", "Escape cancels and focus returns to 修改有效期");
  await row.getByRole("button", { name: "修改有效期" }).click();
  await ed.getByLabel("新的有效期").selectOption("90");
  await shot(page, "expiry-1-editor");
  await ed.getByRole("button", { name: "保存有效期" }).click();
  await ed.waitFor({ state: "detached" });
  const t = (await json("GET", "/api/tokens")).items.find((x) => x.id === tok.id);
  const days = (new Date(t.expires_at) - Date.now()) / 86400000;
  assert(days > 89 && days < 91, `expires in ~90 days: ${days.toFixed(1)}`);
  assert(t.permissions.join() === tok.permissions.join() && t.conversations.map((c) => c.id).join() === conv.id, "permissions and scope unchanged");
  ok("修改有效期: Escape cancels with focus back; 90 days from today saved; permissions and scope unchanged");

  // ------------------------------------------------------------ 2. search and the list filter fold
  await page.goto(`${BASE}/#/search?q=${encodeURIComponent("資料庫")}`);
  const hit = page.locator(".result-list > li", { hasText: STAMP.slice(1) }).first();
  await hit.waitFor();
  assert((await hit.locator("mark").first().innerText()) === "资料库", "traditional query, simplified text highlighted");
  const full = (x) => x.replace(/[!-~]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) + 0xfee0));
  for (const q of ["abc" + STAMP.slice(1).toLowerCase(), full("ABC" + STAMP.slice(1)), "ＡＢＣ" + STAMP.slice(1)]) {
    await page.goto(`${BASE}/#/search?q=${encodeURIComponent(q)}`);
    const r = page.locator(".result-list > li", { hasText: "资料库说明" }).first();
    await r.waitFor();
    assert((await r.locator("mark").first().innerText()) === "ＡＢＣ" + STAMP.slice(1), `stored mixed form highlighted for ${q}`);
  }
  await shot(page, "expiry-2-search");
  await page.goto(`${BASE}/#/`);
  await page.locator(".sidebar").getByRole("searchbox").fill(`专案资料ａｂｃ１２３ ${STAMP}`);
  await page.locator(".conv-item", { hasText: `專案資料ＡＢＣ123 ${STAMP}` }).waitFor();
  await page.locator(".sidebar").getByRole("searchbox").fill("");
  await page.keyboard.press("Control+k");
  await page.locator(".cmd-palette").waitFor();
  await page.keyboard.type(`专案資料ABC１２３ ${STAMP}`);
  await page.locator(".cmd-item .cmd-item-title", { hasText: `專案資料ＡＢＣ123 ${STAMP}` }).waitFor();
  await page.keyboard.press("Escape");
  ok("search: 資料庫 finds 资料库; stored ＡＢＣ+half-width digits found by half-width, full-width and mixed queries, the stored characters marked; the sidebar filter and 快速跳转 fold mixed input too");
  console.log(`ALL ${step} CHECKS PASSED`);
} finally {
  for (const id of cleanup.convs) await json("DELETE", `/api/conversations/${id}`).catch(() => {});
  for (const id of cleanup.tokens) await json("DELETE", `/api/tokens/${id}`).catch(() => {});
  console.log(`cleanup: deleted ${cleanup.convs.length} test conversation(s), revoked ${cleanup.tokens.length} temporary token(s)`);
  await browser.close();
}
