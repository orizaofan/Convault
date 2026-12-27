// Real browser + real /mcp E2E for @agent quick-assign and Tool Trace:
// 1. Typing "@" in the composer opens .mention-menu with matching executors
// 2. Selecting an executor shows .assign-bar; sending creates a WorkItem live
// 3. Executor runs MCP claim_work_item + report_work_progress (with agent tool step) + failing MCP call
// 4. Task detail in WorkPanel renders unified Tool Trace (.work-traces) live with MCP + Agent steps
// 5. Settings -> 调用追踪 (#/settings/traces) renders 24h stats, filter by error, and hide_noise toggle
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { readFile } from "node:fs/promises";
import { chromium } from "playwright";

const BASE = process.env.BASE ?? "http://127.0.0.1:18809";
const PASSWORD = process.env.ADMIN_PASSWORD;
if (!PASSWORD) throw new Error("ADMIN_PASSWORD is required");

const STAMP = "QA" + crypto.randomBytes(3).toString("hex").toUpperCase();
let step = 0;
const ok = (m) => console.log(`✓ ${++step}. ${m}`);

async function mcpCall(token, name, args, { allowError = false } = {}) {
  const initRes = await fetch(`${BASE}/mcp`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "trace-e2e", version: "1.0" } },
    }),
  });
  assert(initRes.ok, `MCP init failed: ${initRes.status}`);
  const sid = initRes.headers.get("mcp-session-id");
  await initRes.text();
  const callRes = await fetch(`${BASE}/mcp`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      ...(sid ? { "Mcp-Session-Id": sid } : {}),
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name, arguments: args } }),
  });
  const body = await callRes.text();
  assert(callRes.ok, `MCP ${name} HTTP failed: ${callRes.status} ${body}`);
  const dataLine = body.split("\n").find((l) => l.startsWith("data: "));
  const parsed = JSON.parse(dataLine ? dataLine.slice(6) : body);
  const res = parsed.result;
  if (res?.isError) {
    if (allowError) return { isError: true, text: res.content?.[0]?.text ?? "" };
    throw new Error(`MCP ${name} error: ${JSON.stringify(res)}`);
  }
  if (res?.structuredContent) return res.structuredContent;
  return JSON.parse(res.content[0].text);
}

const browser = await chromium.launch({ headless: true });
let convId = null;
let tokId = null;
let tok2Id = null;

try {
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: "zh-CN" });
  const page = await ctx.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));

  await page.goto(BASE, { waitUntil: "networkidle" });
  await page.getByLabel("用户名").fill(process.env.ADMIN_USERNAME ?? "admin");
  await page.getByLabel("密码").fill(PASSWORD);
  await page.getByRole("button", { name: "登录" }).click();
  await page.locator(".sidebar").waitFor();

  const csrf = (await ctx.cookies(BASE)).find((x) => x.name.endsWith("cv_csrf"))?.value ?? "";
  const apiReq = async (method, path, data) => {
    const r = await page.request.fetch(`${BASE}${path}`, {
      method,
      headers: { "X-CSRF-Token": csrf },
      ...(data !== undefined ? { data } : {}),
    });
    const txt = await r.text();
    assert(r.ok(), `${method} ${path} failed: ${r.status()} ${txt}`);
    return txt ? JSON.parse(txt) : null;
  };

  const conv = await apiReq("POST", "/api/conversations", { title: `快捷派单追踪-${STAMP}` });
  convId = conv.id;
  const tokName = `Bot${STAMP}`;
  const tok = await apiReq("POST", "/api/tokens", {
    name: tokName,
    conversation_ids: [convId],
    permissions: ["read", "append_messages", "execute_work"],
    expires_in_days: 1,
  });
  tokId = tok.id;
  const tok2Name = `Rev${STAMP}`;
  const tok2 = await apiReq("POST", "/api/tokens", {
    name: tok2Name,
    conversation_ids: [convId],
    permissions: ["read", "append_messages", "execute_work"],
    expires_in_days: 1,
  });
  tok2Id = tok2.id;

  // Seed two context messages for batch quoting & ordinary quote reply
  const seed1 = await apiReq("POST", `/api/conversations/${convId}/messages`, { text: `背景资料一 ${STAMP}` });
  const seed2 = await apiReq("POST", `/api/conversations/${convId}/messages`, { text: `背景资料二 ${STAMP}` });

  await page.goto(`${BASE}/#/c/${convId}`, { waitUntil: "networkidle" });

  // 0a. Ordinary quote reply without @bot
  await page.locator(`#msg-${seed1.seq}`).hover();
  await page.getByLabel(`引用消息 #${seed1.seq}`).click();
  await page.locator(".quote-bar", { hasText: `#${seed1.seq}` }).waitFor();
  const box = page.getByLabel("消息内容");
  await box.fill(`普通引用回复 ${STAMP}`);
  await box.press("Enter");
  const plainReply = page.locator(".msg", { hasText: `普通引用回复 ${STAMP}` });
  await plainReply.waitFor({ timeout: 5000 });
  await plainReply.locator(".msg-quote-item", { hasText: `#${seed1.seq}` }).waitFor();
  ok("Ordinary quote reply created message with clickable quote card");

  // 0b. Batch quote two messages, then "@" pick BotA -> creates WorkItem carrying both materials
  await page.locator(`#msg-${seed1.seq}`).hover();
  await page.getByLabel(`引用消息 #${seed1.seq}`).click();
  await page.locator(`#msg-${seed2.seq}`).hover();
  await page.getByLabel(`引用消息 #${seed2.seq}`).click();
  await page.locator(".quote-bar", { hasText: "引用 2 条消息" }).waitFor();

  // 1. Typing "@" opens .mention-menu and filters executor
  await box.click();
  await box.type(`@${tokName.slice(0, 5)}`);
  const menu = page.locator(".mention-menu");
  await menu.waitFor({ timeout: 5000 });
  await menu.locator(".mention-item", { hasText: tokName }).waitFor();
  ok("@ mention popover opened and filtered executor");

  // 2. Press Enter to pick executor -> .assign-bar appears, "@" text removed
  await box.press("Enter");
  await page.locator(".assign-bar", { hasText: `派单给「${tokName}」` }).waitFor();
  await page.locator(".assign-bar", { hasText: "引用 2 条消息" }).waitFor();
  assert.equal(await box.inputValue(), "", "mention query should be stripped after picking");
  ok("Keyboard Enter picked executor and rendered .assign-bar with batch quote count");

  // Deliver the write to the real backend, lose its response, then retry after a reload.
  async function sendAfterLostReceipt(path) {
    const url = BASE + path;
    let firstBody;
    const loseReply = async route => {
      if (route.request().method() !== "POST") return route.fallback();
      firstBody = route.request().postDataJSON();
      const saved = await route.fetch();
      assert(saved.ok(), "the first write must commit");
      return route.fulfill({ status: 503, json: { detail: "test: acknowledgement unavailable" } });
    };
    await page.route(url, loseReply);
    await box.press("Enter");
    await page.locator(".composer-note[role=alert]").waitFor();
    await page.unroute(url, loseReply);
    await page.reload({ waitUntil: "domcontentloaded" });
    await page.locator(".assign-bar").waitFor();
    // The restored draft can appear before the conversation required for dispatch.
    await page.locator(".conv-header").getByText("快捷派单追踪-" + STAMP).first().waitFor();
    await page.locator(".msg").first().waitFor();
    const retry = page.waitForResponse(r => r.request().method() === "POST" && r.url() === url, { timeout: 5000 });
    await box.press("Enter");
    const response = await retry;
    assert(firstBody?.client_message_id);
    assert.deepEqual(response.request().postDataJSON(), firstBody);
    assert.equal((await response.json()).replayed, true);
  }

  // 3. Send task via composer -> creates WorkItem with both quoted materials & quote cards in bubble
  const taskTitle = `核对指标 ${STAMP}`;
  await box.fill(`${taskTitle}\n请检查全部数据并汇报`);
  await sendAfterLostReceipt(`/api/conversations/${convId}/work-items`);
  await page.locator(".assign-bar").waitFor({ state: "detached", timeout: 5000 });
  const taskMsg = page.locator(".msg", { hasText: taskTitle });
  await taskMsg.waitFor({ timeout: 5000 });
  await taskMsg.locator(".msg-quote-item", { hasText: `#${seed1.seq}` }).waitFor();
  await taskMsg.locator(".msg-quote-item", { hasText: `#${seed2.seq}` }).waitFor();

  const workList = await apiReq("GET", `/api/conversations/${convId}/work-items`);
  assert.equal(workList.items.length, 1, "exactly one work item should be created");
  const wiId = workList.items[0].work_item_id;
  assert.equal(workList.items[0].title, taskTitle);
  assert.equal(workList.items[0].executor?.token_id, tokId);
  const ov = await apiReq("GET", `/api/work-items/${wiId}`);
  const matMsgIds = ov.materials.filter((m) => m.type === "message").map((m) => m.id);
  assert(matMsgIds.includes(seed1.id) && matMsgIds.includes(seed2.id), "both quoted messages must be bound as task materials");
  ok("Batch-quoted quick-assign created standard WorkItem with both materials and quote cards");

  // 4. Bot claims, reports tool trace step, submits result; then test smart continue (@same-bot) vs new task (@other-bot)
  await page.goto(`${BASE}/#/c/${convId}/w/${wiId}`, { waitUntil: "networkidle" });
  const claimed = await mcpCall(tok.token, "claim_work_item", { work_item_id: wiId, idempotency_key: `e2e-claim-${STAMP}` });
  await mcpCall(tok.token, "report_work_progress", {
    run_id: claimed.run_id,
    note: "已跑完校验",
    tool_name: "sql_check",
    step_status: "ok",
    step_detail: `checked 3 tables (${STAMP})`,
  });
  const submitted = await mcpCall(tok.token, "submit_work_result", {
    run_id: claimed.run_id,
    summary: `第一轮结论 ${STAMP}`,
    idempotency_key: `e2e-sub-${STAMP}`,
  });
  // Also trigger a polling call (noise) and an unauthorized failing call
  await mcpCall(tok.token, "list_my_work", {});
  const errCall = await mcpCall(tok.token, "create_conversation", { title: "denied" }, { allowError: true });
  assert(errCall.isError, "expected permission error for create_conversation");

  // 4b. Quote BotA's result message: @BotA auto-continues original task; @BotB defaults to new handoff task!
  const resSeq = submitted.seq;
  await page.locator(`#msg-${resSeq}`).waitFor({ timeout: 8000 });
  await page.locator(`#msg-${resSeq}`).hover();
  await page.getByLabel(`引用消息 #${resSeq}`).click();
  // 1-click suggested @BotA chip appears on quote-bar -> auto-selects "继续任务"
  await page.locator(".quote-bar .quote-quick-at", { hasText: `@${tokName}` }).click();
  await page.locator(".assign-bar", { hasText: `继续任务「${taskTitle}」` }).waitFor();
  await box.fill(`请补充同比数据 ${STAMP}`);
  await sendAfterLostReceipt(`/api/work-items/${wiId}/continue`);
  await page.locator(".assign-bar").waitFor({ state: "detached", timeout: 5000 });
  const workAfterCont = await apiReq("GET", `/api/conversations/${convId}/work-items`);
  assert.equal(workAfterCont.items.length, 1, "quoting result + @same-bot should continue existing task");

  // Now quote BotA's result and pick @BotB -> defaults to creating a NEW handoff task
  await page.locator(`#msg-${resSeq}`).hover();
  await page.getByLabel(`引用消息 #${resSeq}`).click();
  await box.type(`@${tok2Name.slice(0, 5)}`);
  await page.locator(".mention-menu .mention-item", { hasText: tok2Name }).waitFor();
  await box.press("Enter");
  await page.locator(".assign-bar", { hasText: `派单给「${tok2Name}」` }).waitFor();
  await page.locator(".assign-bar .assign-mode-toggle", { hasText: "改为改派原任务" }).waitFor();
  await box.fill(`请复核这份结论 ${STAMP}`);
  await box.press("Enter");
  await page.locator(".assign-bar").waitFor({ state: "detached", timeout: 5000 });
  const workAfterHandoff = await apiReq("GET", `/api/conversations/${convId}/work-items`);
  assert.equal(workAfterHandoff.items.length, 2, "quoting result + @other-bot should default to new handoff task");
  ok("Smart quote routing: @same-bot continued existing task, @other-bot created new handoff task");

  // 5. Verify WorkPanel live-renders Waterfall Tool Trace (.work-traces) with agent chip + span bars
  const traceSec = page.locator(".work-traces");
  await traceSec.waitFor({ timeout: 8000 });
  assert.equal(await traceSec.getAttribute("open"), null);
  await traceSec.locator("summary").click();
  await traceSec.locator(".wf-agent-chip", { hasText: tokName }).waitFor({ timeout: 5000 });
  await traceSec.locator(".trace-tool", { hasText: "claim_work_item" }).waitFor({ timeout: 5000 });
  await traceSec.locator(".trace-tool", { hasText: "sql_check" }).waitFor({ timeout: 5000 });
  await traceSec.locator(".trace-note", { hasText: `checked 3 tables (${STAMP})` }).waitFor({ timeout: 5000 });
  ok("WorkPanel rendered waterfall Tool Trace with agent chips live");

  // 6. Verify Settings -> 调用追踪 (#/settings/traces) with Agent Call Strip + Grouped Waterfall + Timeline toggle
  await page.goto(`${BASE}/#/settings/traces`, { waitUntil: "networkidle" });
  await page.locator(".traces-stats").waitFor({ timeout: 5000 });
  await Promise.all([
    page.waitForResponse(response => {
      const url = new URL(response.url());
      return url.pathname === "/api/ops/traces" && url.searchParams.get("token_id") === tokId && response.ok();
    }),
    page.locator(".trace-agent-card", { hasText: tokName }).click(),
  ]);
  await page.locator(".traces-global .wf-group").first().waitFor({ timeout: 5000 });
  assert.equal(await page.locator(".traces-global .wf-group[open]").count(), 0);
  async function expandTool(name) {
    const group = page.locator(".traces-global .wf-group").filter({ has: page.locator(".trace-tool", { hasText: name }) }).first();
    await group.waitFor();
    if (await group.getAttribute("open") === null) await group.locator("summary").click();
    return group;
  }
  const claimGroup = await expandTool("claim_work_item");
  await claimGroup.locator(".wf-bar").first().waitFor({ timeout: 5000 });
  await claimGroup.locator(".trace-tool", { hasText: "claim_work_item" }).waitFor({ timeout: 5000 });
  // Polling noise (list_my_work) is hidden by default
  assert.equal(await page.locator(".traces-global .trace-tool", { hasText: "list_my_work" }).count(), 0, "list_my_work should be hidden when hide_noise is checked");

  // Switch to timeline view and back to waterfall
  await page.getByRole("button", { name: "按时间" }).click();
  await page.locator(".traces-global .trace-row .trace-tool", { hasText: "claim_work_item" }).waitFor({ timeout: 5000 });
  await page.getByRole("button", { name: "按任务" }).click();

  // Uncheck hide_noise -> list_my_work appears
  await page.getByLabel("隐藏心跳轮询").uncheck();
  await expandTool("list_my_work");
  await page.locator(".traces-global .trace-tool", { hasText: "list_my_work" }).waitFor({ timeout: 5000 });

  // Check only_errors -> create_conversation error row stays and claim_work_item disappears
  await page.getByLabel("仅看失败").check();
  await page.locator(".traces-global .trace-tool", { hasText: "claim_work_item" }).waitFor({ state: "detached", timeout: 5000 });
  await expandTool("create_conversation");
  await page.locator(".traces-global .trace-row.trace-err .trace-tool", { hasText: "create_conversation" }).waitFor({ timeout: 5000 });
  ok("Settings Tool Trace tab rendered agent cards, grouped waterfalls, timeline toggle, and filters");

  await page.getByRole("button", { name: "导出日志" }).click();
  async function downloadLog(format) {
    const [file] = await Promise.all([
      page.waitForEvent("download", { timeout: 8000 }),
      page.getByRole("button", { name: "下载 " + format }).click(),
    ]);
    assert.ok(file.suggestedFilename().endsWith("." + format.toLowerCase()));
    return readFile(await file.path(), "utf8");
  }
  const rows = (await downloadLog("JSONL")).trim().split("\n").map(line => JSON.parse(line));
  assert.ok(rows.some(row => row.tool_name === "create_conversation"));
  assert.ok(rows.every(row => !row.ok && row.token_id === tokId && !("summary" in row) && !("error_message" in row)));
  const csv = await downloadLog("CSV");
  assert.ok(csv.startsWith("\uFEFFid,created_at,"));
  assert.ok(rows.every(row => csv.includes(row.id + ",")));
  assert.ok(!csv.includes("claim_work_item"));
  ok("Downloaded CSV and JSONL with only the selected agent's failures");

  assert.equal(errors.length, 0, `unexpected page errors: ${errors.join("; ")}`);
  console.log("\nALL QUICK-ASSIGN + TOOL TRACE E2E CHECKS PASSED.");
} finally {
  // Best-effort cleanup
  try {
    const ctx2 = await browser.newContext({ locale: "zh-CN" });
    const p2 = await ctx2.newPage();
    await p2.goto(BASE, { waitUntil: "networkidle" });
    await p2.getByLabel("用户名").fill(process.env.ADMIN_USERNAME ?? "admin");
    await p2.getByLabel("密码").fill(PASSWORD);
    await p2.getByRole("button", { name: "登录" }).click();
    await p2.locator(".sidebar").waitFor();
    const csrf2 = (await ctx2.cookies(BASE)).find((x) => x.name.endsWith("cv_csrf"))?.value ?? "";
    if (convId) await p2.request.delete(`${BASE}/api/conversations/${convId}`, { headers: { "X-CSRF-Token": csrf2 } });
    if (tokId) await p2.request.delete(`${BASE}/api/tokens/${tokId}`, { headers: { "X-CSRF-Token": csrf2 } });
    if (tok2Id) await p2.request.delete(`${BASE}/api/tokens/${tok2Id}`, { headers: { "X-CSRF-Token": csrf2 } });
  } catch {
    /* ignore cleanup errors */
  }
  await browser.close();
}
