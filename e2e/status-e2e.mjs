// One status for a conversation across the sidebar, 继续工作, the task strip and the inspector (QA-01,
// 2026-11-14), and English counts and round sentences (QA-02), with synthetic data:
// - two executors running: the sidebar says Claimed · In progress, and 1 more running;
// - one of them revoked while its lease still runs: the sidebar says Executor access ended (with a mark,
//   not colour alone), never In progress; 继续工作, the strip and the inspector say the same; the other one
//   stays discoverable as 1 more running; the same after a reload and in Chinese;
// - a third executor's question outranks the access problem; the running one is still mentioned;
// - the header reads "1 message · 1 attachment"; a delivered result reads "the round 1 result".
// Executors are scripts calling the MCP tools. Cleans up.
//   BASE_URL=... ADMIN_PASSWORD=... [SHOTS_DIR=...] node status-e2e.mjs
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
const shot = async (p, name) => SHOTS && p.screenshot({ path: `${SHOTS}/${name}.png` });
const key = () => "k-" + crypto.randomBytes(8).toString("hex");
let rpc = 0;
async function mcp(token, name, args = {}) {
  const r = await fetch(`${BASE}/mcp`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: ++rpc, method: "tools/call", params: { name, arguments: args } }),
  });
  if (r.status !== 200) return { status: r.status };
  const res = (await r.json()).result;
  if (res.isError) throw new Error(`${name}: ${res.content.map((c) => c.text).join(" ")}`);
  return res.structuredContent;
}

const browser = await chromium.launch();
const context = await browser.newContext({ viewport: { width: 1360, height: 880 }, locale: "en-US" });
const page = await context.newPage();
const errors = [];
page.on("pageerror", (e) => errors.push(e.message));
await page.goto(BASE);
await page.evaluate(() => localStorage.setItem("cv_lang", "en"));
await page.reload();
await page.locator('input[autocomplete="username"]').fill(process.env.ADMIN_USERNAME ?? "admin");
await page.getByLabel("Password").fill(PASSWORD);
await page.getByRole("button", { name: "Sign in" }).click();
await page.locator(".sidebar").waitFor();
const csrf = async () => (await context.cookies(BASE)).find((x) => x.name === "__Host-cv_csrf" || x.name === "cv_csrf")?.value ?? "";
const json = async (method, path, data) => {
  const r = await page.request.fetch(`${BASE}${path}`, { method, data, headers: { "X-CSRF-Token": await csrf() } });
  if (!r.ok()) throw new Error(`${method} ${path}: ${r.status()} ${await r.text()}`);
  return r.json();
};

const EXECUTOR = ["read", "append_messages", "upload_attachments", "execute_work"];
const cleanup = { convs: [], tokens: [] };
try {
  const title = `Status ${STAMP}`;
  const conv = await json("POST", "/api/conversations", { title });
  cleanup.convs.push(conv.id);

  // ------------------------------------------------------------ 1. counts in the header (QA-02)
  await page.goto(`${BASE}/#/c/${conv.id}`);
  const box = page.getByLabel("Message", { exact: true });
  await box.fill(`One file ${STAMP}`);
  await page.locator('input[type="file"]').first().setInputFiles({ name: "one.txt", mimeType: "text/plain", buffer: Buffer.from(`one ${STAMP}\n`) });
  await page.locator(".pending.done", { hasText: "one.txt" }).waitFor();
  await page.getByRole("button", { name: "Send" }).click();
  await page.locator(".msg[id]", { hasText: `One file ${STAMP}` }).waitFor();
  await page.reload();
  const counts = page.locator(".header-counts");
  await counts.filter({ hasText: /^1 message · 1 attachment · / }).waitFor();
  assert(!/attachments|messages/.test(await counts.innerText()), await counts.innerText());
  ok(`header: "${(await counts.innerText()).trim()}"`);

  // ------------------------------------------------------------ 2. two executors running
  const tok = async (name) => {
    const t = await json("POST", "/api/tokens", { name: `${name} ${STAMP} (temporary)`, conversation_ids: [], permissions: EXECUTOR, expires_in_days: 1 });
    cleanup.tokens.push(t.id);
    return t;
  };
  const task = async (t, what) =>
    (await json("POST", `/api/conversations/${conv.id}/work-items`, { title: `${what} ${STAMP}`, instructions: `${what}.`, material_ids: [], executor_token_id: t.id })).work_item.work_item_id;
  const [a, b, d] = [await tok("Agent A"), await tok("Agent B"), await tok("Agent D")];
  const wa = await task(a, "Check figures");
  const wb = await task(b, "Draft notes");
  const ca = await mcp(a.token, "claim_work_item", { work_item_id: wa, idempotency_key: key() });
  const cb = await mcp(b.token, "claim_work_item", { work_item_id: wb, idempotency_key: key() });
  await mcp(a.token, "report_work_progress", { run_id: ca.run_id, note: "halfway", lease_seconds: 600 });
  await mcp(b.token, "report_work_progress", { run_id: cb.run_id, note: "drafting", lease_seconds: 600 });
  const row = page.locator(".sidebar .conv-item", { hasText: title });
  const pill = row.locator(".conv-work-pill .task-progress");
  await page.reload();
  await pill.filter({ hasText: /^Claimed · In progress$/ }).waitFor();
  assert((await row.locator(".conv-work-pill .task-orbit path").count()) === 0, "running is not marked as attention");
  assert((await row.locator(".conv-also").getAttribute("title")) === "1 more running", await row.innerText());
  ok("two executors running: the sidebar says Claimed · In progress · 1 more running");

  // ------------------------------------------------------------ 3. one of them loses access mid-attempt
  await json("DELETE", `/api/tokens/${a.id}`);
  assert((await mcp(a.token, "report_work_progress", { run_id: ca.run_id })).status === 401, "revoked: refused");
  const raw = (await json("GET", `/api/conversations/${conv.id}/work-items`)).items.find((w) => w.work_item_id === wa);
  assert(raw.status === "in_progress" && raw.phase.code === "executor_revoked", `the raw status is still in_progress: ${raw.status} / ${raw.phase?.code}`);
  const revokedSidebar = async (label, also) => {
    await pill.filter({ hasText: label }).waitFor();
    const text = await row.locator(".conv-work-pill").innerText();
    assert(!/In progress|进行中$/.test((await pill.innerText()).trim()), `not in progress: ${text}`);
    assert((await row.locator(".conv-work-pill .task-orbit path").count()) === 1, `a mark besides colour: ${text}`);
    assert((await row.locator(".conv-also").getAttribute("title")) === also, `the running one stays discoverable: ${text}`);
    return text;
  };
  for (const reload of [false, true]) {
    if (reload) await page.reload();
    else await page.goto(`${BASE}/#/`);
    await revokedSidebar("Executor access ended", "1 more running");
  }
  const home = page.locator(".return-view .work-item-row", { hasText: `Check figures ${STAMP}` });
  await home.locator(".work-status", { hasText: "Executor access ended" }).waitFor();
  const homeB = page.locator(".return-view .work-item-row", { hasText: `Draft notes ${STAMP}` });
  await homeB.locator(".work-status", { hasText: "Claimed · In progress" }).waitFor();
  await shot(page, "status-1-revoked-home");
  await page.goto(`${BASE}/#/c/${conv.id}`);
  await page.locator(".work-strip .work-card", { hasText: `Check figures ${STAMP}` }).locator(".work-status", { hasText: "Executor access ended" }).waitFor();
  await page.goto(`${BASE}/#/c/${conv.id}/w/${wa}`);
  const panel = page.locator(".work-panel");
  await panel.locator(".work-title-row .work-status", { hasText: "Executor access ended" }).waitFor();
  await panel.getByRole("button", { name: /Change executor/ }).first().waitFor();
  await revokedSidebar("Executor access ended", "1 more running");
  await shot(page, "status-2-revoked-inspector");
  ok("revoked mid-lease (raw in_progress): sidebar, 继续工作, strip and inspector all say Executor access ended; sidebar marks it and keeps 1 more running; same after reload");

  await page.evaluate(() => localStorage.setItem("cv_lang", "zh"));
  await page.reload();
  await revokedSidebar("执行者已失去权限", "另有 1 项进行中");
  const zh = (await row.locator(".conv-work-pill").textContent()).replace(/^!/, "");
  await panel.locator(".work-title-row .work-status", { hasText: "执行者已失去权限" }).waitFor();
  await page.evaluate(() => localStorage.setItem("cv_lang", "en"));
  await page.reload();
  ok(`Chinese: the same words as the inspector (${zh.slice(0, 40)})`);

  // ------------------------------------------------------------ 4. a question outranks it
  const wd = await task(d, "Pick a date");
  const cd = await mcp(d.token, "claim_work_item", { work_item_id: wd, idempotency_key: key() });
  await mcp(d.token, "request_user_input", { run_id: cd.run_id, question: `Which date? ${STAMP}`, idempotency_key: key() });
  await page.goto(`${BASE}/#/`);
  await pill.filter({ hasText: "Waiting for your answer" }).waitFor();
  assert((await row.locator(".conv-work-pill .task-orbit path").count()) === 1 && (await row.locator(".conv-also").getAttribute("title")) === "1 more running", await row.innerText());
  ok("a question outranks the access problem; the running task is still mentioned");

  // ------------------------------------------------------------ 5. round sentences (QA-02)
  await mcp(b.token, "submit_work_result", { run_id: cb.run_id, summary: `notes ${STAMP}`, idempotency_key: key() });
  await page.goto(`${BASE}/#/c/${conv.id}/w/${wb}`);
  await panel.locator(".progress-trigger").click();
  await panel.getByText(/delivered the round 1 result/).first().waitFor();
  const pt = await panel.innerText();
  assert(!/\dresult|Round \d[a-z]/.test(pt), pt.slice(0, 800));
  await page.goto(`${BASE}/#/`);
  await pill.filter({ hasText: "Waiting for your answer" }).waitFor();
  // Navigation alone brings the row up to date (it used to wait for the 15 s poll).
  await row.locator(".conv-also").waitFor({ state: "detached", timeout: 5000 });
  await page.reload();
  await pill.filter({ hasText: "Waiting for your answer" }).waitFor();
  assert((await row.locator(".conv-also").count()) === 0, `nothing else is running now: ${await row.innerText()}`);
  ok("a delivered result reads 'delivered the round 1 result'; with B done, no 'more running'");
  assert(!errors.length, `no page errors: ${errors.join("; ")}`);
  console.log(`ALL ${step} CHECKS PASSED`);
} finally {
  for (const id of cleanup.convs) await json("DELETE", `/api/conversations/${id}`).catch(() => {});
  for (const id of cleanup.tokens) await json("DELETE", `/api/tokens/${id}`).catch(() => {});
  console.log(`cleanup: deleted ${cleanup.convs.length} test conversation(s), revoked ${cleanup.tokens.length} temporary token(s)`);
  await browser.close();
}
