// The conversation header shows a declared transfer's honest file count (desktop and phone).
// Synthetic data; creates and removes one conversation and one temporary token.
//   BASE_URL=... ADMIN_PASSWORD=... [SHOTS_DIR=...] node transfer-ui-e2e.mjs
import { chromium } from "playwright";
import crypto from "node:crypto";

const BASE = process.env.BASE_URL ?? "http://127.0.0.1:8080";
const PASSWORD = process.env.ADMIN_PASSWORD;
const SHOTS = process.env.SHOTS_DIR;
const STAMP = "T" + crypto.randomBytes(3).toString("hex").toUpperCase();
let step = 0;
const ok = (msg) => console.log(`✓ ${++step}. ${msg}`);
function assert(c, msg) {
  if (!c) throw new Error(`ASSERTION FAILED: ${msg}`);
}
const sha = (b) => crypto.createHash("sha256").update(b).digest("hex");
async function mcp(token, name, args) {
  const r = await fetch(`${BASE}/mcp`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
  });
  const res = (await r.json()).result;
  if (res.isError) throw new Error(`${name}: ${res.content.map((c) => c.text).join(" ")}`);
  return res.structuredContent;
}

const browser = await chromium.launch();
const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: "zh-CN" });
const page = await context.newPage();
await page.goto(BASE);
await page.locator('input[autocomplete="username"]').fill(process.env.ADMIN_USERNAME ?? "admin");
await page.getByLabel("密码").fill(PASSWORD);
await page.getByRole("button", { name: "登录" }).click();
await page.locator(".sidebar").waitFor();
const csrf = async () => (await context.cookies(BASE)).find((x) => x.name === "__Host-cv_csrf" || x.name === "cv_csrf")?.value ?? "";
const json = async (method, path, data) => {
  const r = await page.request.fetch(`${BASE}${path}`, { method, data, headers: { "X-CSRF-Token": await csrf() } });
  if (!r.ok()) throw new Error(`${method} ${path}: ${r.status()}`);
  return r.json();
};
const cleanup = { conv: null, tok: null };
try {
  const conv = await json("POST", "/api/conversations", { title: `转存状态 ${STAMP}` });
  cleanup.conv = conv.id;
  const tok = await json("POST", "/api/tokens", {
    name: `transfer-ui ${STAMP} (temporary)`, conversation_ids: [conv.id], expires_in_days: 1,
    permissions: ["read", "append_messages", "upload_attachments"],
  });
  cleanup.tok = tok.id;
  const files = { "proj/a.txt": Buffer.from("alpha"), "proj/b.txt": Buffer.from("beta"), "proj/c.txt": Buffer.from("gamma") };
  const items = Object.entries(files).map(([path, d]) => ({ path, size_bytes: d.length, sha256: sha(d) }));
  items.push({ path: "proj/tmp.wav", size_bytes: 4, sha256: sha("RIFF"), selected: false, exclusion_reason: "临时试音" });
  const out = await mcp(tok.token, "start_file_transfer", { conversation_id: conv.id, label: `归档 ${STAMP}`, items });
  await page.goto(`${BASE}/#/c/${conv.id}`);
  const line = page.locator(".transfer-line");
  await line.waitFor();
  assert((await line.innerText()) === "文件转存：已存 0 / 3 个，未完成（1 个已排除）", await line.innerText());
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/transfer-1-incomplete.png` });
  ok("the header says 0 of 3 stored, incomplete, with the exclusion disclosed");

  // One file arrives (sent with its capability only) and is attached: the line updates by itself.
  const e = out.send.find((x) => x.path === "proj/a.txt");
  const r = await fetch(`${BASE}/api/upload-sessions/${e.upload_id}/chunks/0`, {
    method: "PUT", body: files["proj/a.txt"],
    headers: { Authorization: e.authorization, "Content-Type": "application/octet-stream" },
  });
  assert(r.status === 200, `chunk ${r.status}`);
  await mcp(tok.token, "continue_file_transfer", { transfer_id: out.transfer_id });
  await page.locator(".transfer-line", { hasText: "已存 1 / 3 个" }).waitFor({ timeout: 20000 });
  await page.locator(".msg", { hasText: "proj/a.txt" }).first().waitFor();
  ok("after one file is verified and attached, the header reads 1 of 3 and the server's message lists its path");

  const phone = await browser.newContext({ viewport: { width: 390, height: 844 }, locale: "zh-CN", isMobile: true, hasTouch: true });
  await phone.addCookies(await context.cookies(BASE));
  const p2 = await phone.newPage();
  await p2.goto(`${BASE}/#/c/${conv.id}`);
  await p2.locator(".transfer-line").waitFor();
  const overflow = await p2.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  assert(overflow <= 1, `no horizontal scroll (${overflow})`);
  if (SHOTS) await p2.screenshot({ path: `${SHOTS}/transfer-2-phone.png` });
  await phone.close();
  ok("the line fits a phone header");
  console.log(`ALL ${step} CHECKS PASSED`);
} finally {
  if (cleanup.conv) await json("DELETE", `/api/conversations/${cleanup.conv}`).catch(() => {});
  if (cleanup.tok) await json("DELETE", `/api/tokens/${cleanup.tok}`).catch(() => {});
  console.log("cleanup: deleted the test conversation and revoked the temporary token");
  await browser.close();
}
