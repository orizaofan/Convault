// Settings → 令牌: edit an existing token's permissions (presets, exact diff, confirmation for increases),
// separate from its conversation access, on desktop and phone layouts. Disposable token; revoked at the end.
//   BASE_URL=... ADMIN_PASSWORD=... [SHOTS_DIR=...] node token-permissions-ui-e2e.mjs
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
const STAMP = "P" + crypto.randomBytes(3).toString("hex").toUpperCase();
let step = 0;
const ok = (msg) => console.log(`✓ ${++step}. ${msg}`);
function assert(c, msg) {
  if (!c) throw new Error(`ASSERTION FAILED: ${msg}`);
}
const shot = async (p, name) => SHOTS && p.screenshot({ path: `${SHOTS}/${name}.png`, fullPage: true });

async function mcp(token, name, args) {
  const r = await fetch(`${BASE}/mcp`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
  });
  const res = (await r.json()).result;
  return res.isError ? { error: res.content.map((c) => c.text).join(" ") } : res.structuredContent;
}

const browser = await chromium.launch();
async function session(viewport) {
  const context = await browser.newContext({ viewport, locale: "zh-CN", isMobile: viewport.width < 500, hasTouch: viewport.width < 500 });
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
const A = await session({ width: 1280, height: 900 });
try {
  const conv = await A.json("POST", "/api/conversations", { title: `权限编辑 ${STAMP}` });
  cleanup.convs.push(conv.id);
  const tok = await A.json("POST", "/api/tokens", {
    name: `权限编辑测试 ${STAMP}`, conversation_ids: [conv.id], expires_in_days: 1,
    permissions: ["read", "export", "create_conversations", "append_messages", "upload_attachments"],
  });
  cleanup.tokens.push(tok.id);
  const args = { conversation_id: conv.id, title: "t", instructions: "i", idempotency_key: "k-" + crypto.randomBytes(6).toString("hex") };
  assert((await mcp(tok.token, "create_work_item", args)).error?.includes("manage_work"), "refused before");

  const { page } = A;
  await page.goto(`${BASE}/#/settings/tokens`);
  const row = page.locator(`[data-token-id="${tok.id}"]`);
  await row.waitFor();
  await openRow(row);
  assert((await row.locator("dt", { hasText: "能做什么" }).count()) === 1 && (await row.locator("dt", { hasText: "能访问" }).count()) === 1, "two labelled facts");
  await row.getByRole("button", { name: "编辑权限" }).click();
  const editor = row.getByRole("group", { name: `编辑令牌「权限编辑测试 ${STAMP}」的权限` });
  await editor.getByRole("button", { name: "接收端（记录 + 管理任务）" }).click();
  assert((await editor.locator(".perm-diff").innerText()).trim() === "新增：管理任务", "exact diff shown");
  await shot(page, "perm-1-editor-desktop");
  await editor.getByRole("button", { name: "保存权限" }).click();
  const dialog = page.locator(".dialog[role=alertdialog]");
  await dialog.waitFor();
  const text = await dialog.innerText();
  assert(text.includes("新增：管理任务") && !text.includes("移除") && text.includes("无需更换令牌"), "confirmation lists the exact change");
  await shot(page, "perm-2-confirm");
  // The permission chip also appears in the unsaved preset preview.
  const [saved] = await Promise.all([
    page.waitForResponse(r => r.request().method() === "PUT" && new URL(r.url()).pathname === `/api/tokens/${tok.id}/permissions`),
    dialog.locator(".dialog-confirm").click(),
  ]);
  assert(saved.ok(), `permission update returned ${saved.status()}`);
  await editor.waitFor({ state: "detached" });
  await row.locator(".perm-list span", { hasText: "管理任务" }).waitFor();
  ok("the editor shows two separate concerns, applies the 接收端 preset, shows the exact increase and confirms it");

  const w = await mcp(tok.token, "create_work_item", args);
  assert(w.saved, `same token works now: ${JSON.stringify(w).slice(0, 200)}`);
  const after = (await A.json("GET", "/api/tokens")).items.find((t) => t.id === tok.id);
  assert(after.prefix === tok.prefix && after.conversations.map((c) => c.id).join() === conv.id && after.expires_at === tok.expires_at, "identity, scope, expiry kept");
  ok("the same token (same secret) can create a work item at once; prefix, scope and expiry unchanged");

  // Removal: no confirmation needed, takes effect on the next call.
  await row.getByRole("button", { name: "编辑权限" }).click();
  await editor.locator(".perm-details > summary").click(); // individual permissions fold under the presets
  await editor.getByRole("checkbox", { name: /管理任务/ }).uncheck();
  assert((await editor.locator(".perm-diff").innerText()).trim() === "移除：管理任务", "removal diff");
  await editor.getByRole("button", { name: "保存权限" }).click();
  await row.getByRole("button", { name: "编辑权限" }).waitFor();
  await row.locator(".perm-list span", { hasText: "管理任务" }).waitFor({ state: "detached" });
  const denied = await mcp(tok.token, "add_work_input", { work_item_id: w.work_item.work_item_id, kind: "decision", text: "x", idempotency_key: "k-" + crypto.randomBytes(6).toString("hex") });
  assert(denied.error?.includes("manage_work"), "next call denied");
  ok("removing the permission saves without a prompt and the next task call is denied");

  // Phone: tokens as cards, both editors usable.
  const B = await session({ width: 390, height: 844 });
  await B.page.goto(`${BASE}/#/settings/tokens`);
  const prow = B.page.locator(`[data-token-id="${tok.id}"]`);
  await openRow(prow);
  await prow.getByRole("button", { name: "编辑权限" }).click();
  await prow.getByRole("button", { name: "执行端" }).waitFor();
  await prow.getByRole("button", { name: "取消" }).click(); // one editor at a time
  await prow.getByRole("button", { name: "编辑范围" }).click();
  await prow.getByRole("group", { name: /的会话范围/ }).waitFor();
  const overflow = await B.page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  assert(overflow <= 1, `no horizontal page scroll on the phone (${overflow}px)`);
  await prow.scrollIntoViewIfNeeded();
  await shot(B.page, "perm-3-phone-editors");
  await B.context.close();
  ok("on a phone each token is a card; the permission and scope editors fit without horizontal scrolling");

  // Revoked tokens offer no editor.
  await A.json("DELETE", `/api/tokens/${tok.id}`);
  cleanup.tokens = [];
  await page.reload();
  assert(!(await page.locator(`[data-token-id="${tok.id}"]`).getByRole("button", { name: "编辑权限" }).count()), "no editor on revoked");
  ok("a revoked token shows no permission editor");
  console.log(`ALL ${step} CHECKS PASSED`);
} finally {
  for (const id of cleanup.convs) await A.json("DELETE", `/api/conversations/${id}`).catch(() => {});
  for (const id of cleanup.tokens) await A.json("DELETE", `/api/tokens/${id}`).catch(() => {});
  console.log("cleanup: test conversation deleted, test token revoked");
  await browser.close();
}
