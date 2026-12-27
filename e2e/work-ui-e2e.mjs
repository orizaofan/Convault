// Work items in the web app: create a task from an existing message (no re-upload), watch a (scripted)
// executor claim it, add a requirement, answer its question, see the generated result, then continue it
// from a second, independent browser session with a phone layout, and cancel it from the first.
// The draft in the composer and keyboard focus must survive. Synthetic data; cleans up at the end.
//   BASE_URL=... ADMIN_PASSWORD=... [SHOTS_DIR=...] node work-ui-e2e.mjs
// The executor here is a script calling the MCP tools (protocol only), not a model.
import { chromium } from "playwright";
import crypto from "node:crypto";

const BASE = process.env.BASE_URL ?? "http://127.0.0.1:8080";
const PASSWORD = process.env.ADMIN_PASSWORD;
const SHOTS = process.env.SHOTS_DIR;
const STAMP = "W" + crypto.randomBytes(3).toString("hex").toUpperCase();
let step = 0;
const ok = (msg) => console.log(`✓ ${++step}. ${msg}`);
function assert(c, msg) {
  if (!c) throw new Error(`ASSERTION FAILED: ${msg}`);
}
const shot = async (p, name) => SHOTS && p.screenshot({ path: `${SHOTS}/${name}.png` });
const sha = (b) => crypto.createHash("sha256").update(b).digest("hex");
const key = () => "k-" + crypto.randomBytes(8).toString("hex");

let rpcId = 0;
async function mcp(token, name, args) {
  const r = await fetch(`${BASE}/mcp`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method: "tools/call", params: { name, arguments: args } }),
  });
  if (r.status !== 200) return { error: `HTTP ${r.status}` };
  const res = (await r.json()).result;
  if (res.isError) throw new Error(`${name}: ${res.content.map((c) => c.text).join(" ")}`);
  return res.structuredContent;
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
  const json = async (method, path, data, headers = {}) => {
    const r = await page.request.fetch(`${BASE}${path}`, { method, data, headers: { "X-CSRF-Token": await csrf(), ...headers } });
    if (!r.ok()) throw new Error(`${method} ${path}: ${r.status()} ${await r.text()}`);
    return r.json();
  };
  return { context, page, json };
}

const cleanup = { convs: [], tokens: [] };
const A = await session({ width: 1280, height: 820 });
try {
  // ------------------------------------------------------------ fixtures (stored once)
  const conv = await A.json("POST", "/api/conversations", { title: `差旅资料 ${STAMP}` });
  cleanup.convs.push(conv.id);
  const csv = Buffer.from("person,amount\n张三,553.5\n李四,860\n");
  const att = await A.json("POST", `/api/conversations/${conv.id}/uploads?filename=expenses.csv`, csv, { "Content-Type": "text/csv" });
  const note = await A.json("POST", `/api/conversations/${conv.id}/messages`, { text: `十月报销明细 ${STAMP}`, attachment_ids: [att.id] });
  const ex = await A.json("POST", "/api/tokens", {
    name: `执行端 ${STAMP}（脚本）`, conversation_ids: [], permissions: ["read", "append_messages", "upload_attachments", "execute_work"], expires_in_days: 1,
  });
  cleanup.tokens.push(ex.id);

  const { page } = A;
  await page.goto(`${BASE}/#/c/${conv.id}`);
  await page.locator(".composer textarea").fill(`草稿 ${STAMP}`);
  const msg = page.locator(`#msg-${note.seq}`);
  await msg.hover();
  await msg.getByRole("button", { name: `消息 #${note.seq} 的更多操作` }).click();
  await page.getByRole("menuitem", { name: "以此创建任务…" }).click();
  const panel = page.locator(".work-panel");
  await panel.getByLabel("任务名称").fill(`报销汇总 ${STAMP}`);
  await panel.getByLabel("要做什么").fill("按人员汇总金额，生成 summary.md。");
  await panel.locator(".agent-option", { hasText: ex.name }).click();
  assert((await panel.locator(".work-material").count()) === 1, "the picked message is the material");
  await shot(page, "work-1-create-from-message");
  await panel.getByRole("button", { name: "授权并派单" }).click();
  await panel.locator(".work-detail").waitFor();
  // The script executor has not polled yet, so the task says so (执行端未连接) instead of just 待领取.
  assert(/^(待领取|执行端未连接)$/.test(await panel.locator(".work-status").first().innerText()), "created, waiting for the executor");
  assert((await panel.locator(".work-file").count()) === 1, "the referenced file is listed (not re-uploaded)");
  assert((await page.locator(".composer textarea").inputValue()) === `草稿 ${STAMP}`, "composer draft kept");
  ok("created a work item from an existing message and file, assigned the executor; the composer draft was kept");

  // ------------------------------------------------------------ executor claims, user adds a requirement
  const wid = (await mcp(ex.token, "list_my_work", {})).items[0].work_item_id;
  const files = (await A.json("GET", `/api/conversations/${conv.id}/files?limit=10`)).items.length;
  const claim = await mcp(ex.token, "claim_work_item", { work_item_id: wid, idempotency_key: key() });
  await panel.locator(".work-status", { hasText: "进行中" }).waitFor({ timeout: 15000 });
  assert((await panel.getByLabel("补充说明").count()) === 0, "the text box opens only when asked for");
  await panel.getByRole("button", { name: "补充要求" }).click();
  await panel.getByLabel("补充说明").fill("金额保留两位小数。");
  await panel.getByRole("button", { name: "添加" }).click();
  await panel.locator(".tag.warn", { hasText: "未纳入" }).waitFor();
  await shot(page, "work-2-in-progress-not-incorporated");
  ok("the panel followed the claim (进行中) and showed the new requirement as 未纳入");

  // ------------------------------------------------------------ question and answer
  await mcp(ex.token, "request_user_input", { run_id: claim.run_id, question: "币种按人民币吗？", idempotency_key: key() });
  await panel.locator(".work-question").waitFor({ timeout: 15000 });
  // 2026-11-14: answered in the conversation's composer, bound to the question.
  await panel.getByRole("button", { name: "在对话中回答" }).click();
  await page.locator(".reply-bar").waitFor();
  await page.getByLabel("消息内容", { exact: true }).fill("是，人民币。");
  await page.getByRole("button", { name: "发送回答" }).click();
  await page.locator(".reply-bar").waitFor({ state: "detached" });
  if (!(await panel.count())) await page.locator(".conv-header").getByRole("button", { name: /^任务/ }).click();
  await panel.locator(".work-status", { hasText: /待领取|执行端未连接/ }).first().waitFor(); // the script never reports status: not polling
  ok("the executor's question appeared; answering made the item claimable again");

  // ------------------------------------------------------------ result with a generated file
  const c2 = await mcp(ex.token, "claim_work_item", { work_item_id: wid, idempotency_key: key() });
  assert(c2.context.instructions.every((i) => i.incorporated), "attempt 2 took every input into account");
  const out = Buffer.from("| 人员 | 金额 |\n|---|---:|\n| 张三 | 553.50 |\n| 李四 | 860.00 |\n");
  const b = await mcp(ex.token, "begin_attachment_upload", { conversation_id: conv.id, filename: "summary.md", size_bytes: out.length, sha256: sha(out), idempotency_key: key() });
  const put = await fetch(b.upload.chunk_url.replace("{offset}", "0"), { method: "PUT", body: out, headers: { Authorization: `Bearer ${ex.token}`, ...b.upload.headers } });
  assert(put.status === 200, `chunk PUT ${put.status}`);
  await mcp(ex.token, "complete_attachment_upload", { upload_id: b.upload_id });
  await mcp(ex.token, "submit_work_result", { run_id: c2.run_id, summary: "已生成 summary.md。", upload_ids: [b.upload_id], idempotency_key: key() });
  await panel.locator(".work-status", { hasText: /已交付|新结果/ }).first().waitFor({ timeout: 15000 }); // delivered, not "done"
  await panel.locator(".work-entry.is-result .tag.generated").waitFor();
  const resultMsg = page.locator(".msg", { has: page.locator(".work-tag.k-result") });
  await resultMsg.locator(".file-card .tag.generated").waitFor({ timeout: 10000 });
  await shot(page, "work-3-completed-result");
  await resultMsg.getByRole("button", { name: /来源详情/ }).click();
  const details = await resultMsg.locator(".source-details").innerText();
  assert(details.includes("提交者（已验证）") && details.includes("处理者"), "source details: verified submitter and processor");
  await shot(page, "work-4-source-details");
  ok("the result and its generated file appeared in the panel and the stream; source details name the executor token");

  // This panel was opened from the source message’s actions.
  await panel.locator(".work-detail h4").click();
  await page.keyboard.press("Escape");
  await panel.waitFor({ state: "detached" });
  assert(await msg.getByRole("button", { name: `消息 #${note.seq} 的更多操作` }).evaluate(el => el === document.activeElement), "focus returns to the source message’s actions");
  ok("Escape closed the panel and focus returned to the source message’s actions");

  // ------------------------------------------------------------ another device: phone layout, fresh session
  const B = await session({ width: 390, height: 844 });
  await B.page.getByRole("button", { name: "任务", exact: true }).click();
  await B.page.locator(".work-item-row", { hasText: `报销汇总 ${STAMP}` }).click();
  const bp = B.page.locator(".work-panel");
  await bp.locator(".work-detail").waitFor();
  assert((await bp.locator(".work-entry").count()) >= 4, "instruction, follow-up, answer and result visible");
  assert((await bp.locator(".work-file").count()) >= 2, "original and generated files available");
  await shot(B.page, "work-5-phone-other-session");
  await bp.getByRole("button", { name: /基于第 \d+ 轮继续…/ }).click();
  await bp.getByLabel("后续要求").fill("再补一个英文版本。");
  await bp.getByRole("button", { name: "继续" }).click();
  await bp.locator(".work-status", { hasText: /待领取|执行端未连接/ }).first().waitFor();
  assert((await A.json("GET", `/api/conversations/${conv.id}/files?limit=10`)).items.length === files + 1, "only the generated file was added");
  ok("a second, independent session (phone layout) found the item, saw everything, and continued it without re-uploading");

  // Back on the first session: the reopened item appears in the strip; cancel it from there.
  await page.locator(".work-strip .work-card", { hasText: `报销汇总 ${STAMP}` }).waitFor({ timeout: 15000 });
  await shot(page, "work-6-strip-reopened");
  await page.locator(".work-strip .work-card").first().click();
  // 取消任务 lives in the task's ⋯ menu, not next to the normal actions.
  assert((await panel.getByRole("button", { name: "取消任务" }).count()) === 0, "no cancel button beside the actions");
  await panel.getByRole("button", { name: "任务操作" }).click();
  await page.getByRole("menuitem", { name: "取消任务" }).click();
  await page.locator(".dialog[role=alertdialog] .dialog-confirm").click();
  await panel.locator(".work-status", { hasText: "已取消" }).waitFor();
  assert((await page.locator(".composer textarea").inputValue()) === `草稿 ${STAMP}`, "draft still kept");
  ok("the first session saw the reopened item in the strip and cancelled it (confirmation dialog); the draft survived");

  // Phone: 任务 is in the ⋯ menu.
  await B.page.getByRole("button", { name: "关闭任务面板" }).click();
  await B.page.locator(".conv-header").getByRole("button", { name: "会话操作" }).click();
  await B.page.getByRole("menuitem", { name: /^任务/ }).click();
  const cancelled = bp.locator("details").filter({ has: B.page.locator("summary", { hasText: "已取消的任务" }) });
  // Before the other session's cancellation arrives via SSE, the single active
  // task shortcut can open its detail. Check the update there and return to the list.
  const back = bp.getByRole("button", { name: "返回任务列表" });
  await back.or(cancelled.locator("summary")).first().waitFor();
  if (await back.isVisible()) {
    await bp.locator(".work-status", { hasText: "已取消" }).waitFor();
    await back.click();
  }
  await cancelled.locator("summary").click();
  await cancelled.locator(".work-row", { hasText: `报销汇总 ${STAMP}` }).waitFor();
  await shot(B.page, "work-7-phone-list");
  ok("on a phone the 任务 panel opens from the ⋯ menu");
  await B.context.close();
  console.log(`ALL ${step} CHECKS PASSED`);
} finally {
  for (const id of cleanup.convs) await A.json("DELETE", `/api/conversations/${id}`).catch(() => {});
  for (const id of cleanup.tokens) await A.json("DELETE", `/api/tokens/${id}`).catch(() => {});
  console.log(`cleanup: deleted ${cleanup.convs.length} test conversation(s), revoked ${cleanup.tokens.length} test token(s)`);
  await browser.close();
}
