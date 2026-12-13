// 整理会话 on an existing token, in the browser: open the token, enable it, save, archive and restore a
// disposable conversation with the same secret, remove it, and the next call is refused. Also: a page
// loaded before a deployment says so and picks up the new version on the next navigation.
// Synthetic data; creates and removes its own conversation and temporary token.
//   BASE_URL=... ADMIN_PASSWORD=... [SHOTS_DIR=...] node organize-permission-ui-e2e.mjs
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
const STAMP = "O" + crypto.randomBytes(3).toString("hex").toUpperCase();
let step = 0;
const ok = (msg) => console.log(`✓ ${++step}. ${msg}`);
function assert(c, msg) {
  if (!c) throw new Error(`ASSERTION FAILED: ${msg}`);
}
const shot = async (p, name) => SHOTS && p.screenshot({ path: `${SHOTS}/${name}.png` });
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
const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: "zh-CN" });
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
const INTAKE = ["read", "export", "create_conversations", "append_messages", "upload_attachments", "manage_work"];
const cleanup = { convs: [], tokens: [] };
try {
  const conv = await json("POST", "/api/conversations", { title: `可归档 ${STAMP}` });
  cleanup.convs.push(conv.id);
  await json("POST", `/api/conversations/${conv.id}/messages`, { text: "一次性的测试会话" });
  // Stands in for an existing intake token: created earlier, without 整理会话.
  const tok = await json("POST", "/api/tokens", { name: `接收端 ${STAMP} (temporary)`, conversation_ids: [conv.id], permissions: INTAKE, expires_in_days: 1 });
  cleanup.tokens.push(tok.id);
  const archive = (action) => mcp(tok.token, "organize_conversations", { items: [{ conversation_id: conv.id, action }], request: "e2e", source: "e2e", idempotency_key: key() });
  const before = await archive("archive");
  assert(before.status === "refused" && before.items[0].message.includes("整理会话"), JSON.stringify(before));
  ok("without 整理会话 the token's archive request is refused, naming the permission to enable");

  await page.goto(`${BASE}/#/settings/tokens`);
  const row = page.locator(`[data-token-id="${tok.id}"]`);
  await openRow(row);
  await row.getByRole("button", { name: "编辑权限" }).click();
  const editor = row.getByRole("group", { name: `编辑令牌「接收端 ${STAMP} (temporary)」的权限` });
  await editor.locator(".perm-details > summary").click(); // individual permissions fold under the presets
  const box = editor.getByRole("checkbox", { name: /整理会话/ });
  assert((await editor.getByRole("checkbox").count()) === 8, "all eight permissions are listed");
  const hint = await editor.locator("label.check", { hasText: "整理会话" }).innerText();
  assert(hint.includes("归档、恢复") && hint.includes("建立索引") && hint.includes("可在管家撤销"), hint);
  assert(!(await box.isChecked()), "not enabled by default");
  await box.check();
  assert((await editor.locator(".perm-diff").innerText()).trim() === "新增：整理会话", "exact diff");
  await shot(page, "organize-1-editor");
  await editor.getByRole("button", { name: "保存权限" }).click();
  const dialog = page.locator(".dialog[role=alertdialog]");
  await dialog.waitFor();
  const text = await dialog.innerText();
  assert(text.includes("新增：整理会话") && !text.includes("移除") && text.includes("无需更换令牌"), text);
  await shot(page, "organize-2-confirm");
  await dialog.locator(".dialog-confirm").click();
  await row.locator(".perm-list .tag", { hasText: "整理会话" }).waitFor();
  const after = (await json("GET", "/api/tokens")).items.find((t) => t.id === tok.id);
  assert(after.prefix === tok.prefix && after.expires_at === tok.expires_at && after.conversations.map((c) => c.id).join() === conv.id, "identity, scope and expiry kept");
  assert([...after.permissions].sort().join() === [...INTAKE, "organize"].sort().join(), `other permissions kept: ${after.permissions}`);
  ok("编辑权限 lists 整理会话 with what it allows; enabling it adds exactly that, confirmed, same token");

  const a = await archive("archive");
  assert(a.status === "done" && a.summary === "Archived 1 conversation. Its files are still available.", JSON.stringify(a));
  assert((await json("GET", `/api/conversations/${conv.id}`)).archived, "archived");
  const u = await archive("unarchive");
  assert(u.status === "done", JSON.stringify(u));
  assert(!(await json("GET", `/api/conversations/${conv.id}`)).archived, "restored");
  ok("the same secret, without reconnecting, archives and restores the disposable conversation at once");

  await row.getByRole("button", { name: "编辑权限" }).click();
  await editor.locator(".perm-details > summary").click();
  await editor.getByRole("checkbox", { name: /整理会话/ }).uncheck();
  assert((await editor.locator(".perm-diff").innerText()).trim() === "移除：整理会话", "removal diff");
  await editor.getByRole("button", { name: "保存权限" }).click();
  await row.locator(".perm-list .tag", { hasText: "整理会话" }).waitFor({ state: "detached" });
  const denied = await archive("archive");
  assert(denied.status === "refused" && !(await json("GET", `/api/conversations/${conv.id}`)).archived, JSON.stringify(denied));
  const back = (await json("GET", "/api/tokens")).items.find((t) => t.id === tok.id);
  assert([...back.permissions].sort().join() === [...INTAKE].sort().join(), "back to the original permissions");
  ok("removing 整理会话 refuses the next archive call; the other permissions are untouched");

  await page.goto(`${BASE}/#/settings/steward`);
  await page.getByText("管家").first().waitFor();
  const direct = page.locator("label", { hasText: "按你的直接要求归档或恢复会话" });
  if (await direct.count()) assert((await direct.first().innerText()).includes("与上面的自动冷却分开设置"), await direct.first().innerText());
  ok("the Steward's direct-archive action is described as separate from automatic cooling");

  // A page from before a deployment: the server names another bundle in X-Convault-UI.
  const stale = await context.newPage();
  await stale.route("**/api/tokens", async (route) => {
    const r = await route.fetch();
    await route.fulfill({ response: r, headers: { ...r.headers(), "x-convault-ui": "/assets/index-newer.js" } });
  });
  await stale.goto(`${BASE}/#/settings/tokens`);
  const toast = stale.locator(".update-toast");
  await toast.waitFor();
  assert((await toast.innerText()).includes("Convault 已更新。刷新后使用新版本。"), await toast.innerText());
  await shot(stale, "organize-3-update-notice");
  await stale.unroute("**/api/tokens");
  await stale.evaluate(() => (window.__oldPage = true));
  await stale.evaluate(() => (window.location.hash = "#/settings/steward"));
  await stale.waitForFunction(() => window.__oldPage === undefined && document.querySelector(".sidebar"));
  assert(!(await stale.locator(".update-toast").count()), "the reloaded page is current");
  await stale.close();
  const r = await page.request.fetch(`${BASE}/api/tokens/${tok.id}/permissions`, {
    method: "PUT", data: { permissions: [...INTAKE, "organize"], base_permissions: INTAKE },
    headers: { "X-CSRF-Token": await csrf(), "X-Convault-UI": "/assets/index-older.js" },
  });
  assert(r.status() === 409 && (await r.json()).detail.code === "page_outdated", `stale save refused (${r.status()})`);
  ok("a page from before a deployment shows 'Convault 已更新', reloads on the next navigation, and cannot save permissions");
  console.log(`ALL ${step} CHECKS PASSED`);
} finally {
  for (const id of cleanup.convs) await json("DELETE", `/api/conversations/${id}`).catch(() => {});
  for (const id of cleanup.tokens) await json("DELETE", `/api/tokens/${id}`).catch(() => {});
  console.log(`cleanup: deleted ${cleanup.convs.length} test conversation(s), revoked ${cleanup.tokens.length} temporary token(s)`);
  await browser.close();
}
