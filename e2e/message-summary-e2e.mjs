// Real browser + real /mcp E2E for long-message folding and Steward message summarization:
// 1. Short message stays unfolded (no fold bar)
// 2. Tall long message (with fenced code block) auto-folds cleanly with bottom fade, expands & collapses
// 3. Clicking "让管家总结" shows live pending status, wakes Steward in list_my_work, Steward writes summary
//    via MCP steward_summarize_message -> SSE transforms bubble live into .msg-summary-card without reload
// 4. Expand original reveals untouched original + code block; collapse returns to summary card; clear removes it
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { chromium } from "playwright";

const BASE = process.env.BASE ?? "http://127.0.0.1:18809";
const PASSWORD = process.env.ADMIN_PASSWORD;
if (!PASSWORD) throw new Error("ADMIN_PASSWORD is required");

const STAMP = "SUM" + crypto.randomBytes(3).toString("hex").toUpperCase();
let step = 0;
const ok = (m) => console.log(`✓ ${++step}. ${m}`);

async function mcpCall(token, name, args) {
  const initRes = await fetch(`${BASE}/mcp`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "summary-e2e", version: "1.0" } },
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
  assert(callRes.ok, `MCP ${name} failed: ${callRes.status} ${body}`);
  const dataLine = body.split("\n").find((l) => l.startsWith("data: "));
  const parsed = JSON.parse(dataLine ? dataLine.slice(6) : body);
  const res = parsed.result;
  if (res?.structuredContent) return res.structuredContent;
  return JSON.parse(res.content[0].text);
}

const browser = await chromium.launch({ headless: true });
let convId = null;
let tokId = null;
let prevSteward = null;

try {
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: "zh-CN" });
  const page = await ctx.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));

  await page.goto(BASE, { waitUntil: "networkidle" });
  await page.locator('input[autocomplete="username"]').fill(process.env.ADMIN_USERNAME ?? "admin");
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

  prevSteward = await apiReq("GET", "/api/steward");
  const conv = await apiReq("POST", "/api/conversations", { title: `长消息总结-${STAMP}` });
  convId = conv.id;
  const tok = await apiReq("POST", "/api/tokens", {
    name: `steward-sum-${STAMP}`,
    conversation_ids: [convId],
    permissions: ["read", "execute_work"],
    expires_in_days: 1,
  });
  tokId = tok.id;

  await apiReq("PUT", "/api/steward", {
    executor_token_id: tokId,
    conversation_ids: [convId],
    interval_minutes: 60,
    actions: { index: false, rename: false, describe: false, summarize: true, cool: false, propose: false },
    preferences: "",
    paused: false,
  });

  await page.goto(`${BASE}/#/c/${convId}`, { waitUntil: "networkidle" });

  // 1. Short message stays unfolded
  await page.getByLabel("消息内容").fill(`简短回复 ${STAMP}`);
  await page.getByLabel("消息内容").press("Enter");
  const shortMsg = page.locator(".msg.outgoing", { hasText: `简短回复 ${STAMP}` });
  await shortMsg.waitFor();
  assert.equal(await shortMsg.locator(".msg-fold-bar").count(), 0, "short message should not show fold bar");
  ok("Short message renders normally with no fold bar");

  // 2. Long message with code block auto-folds, expands & collapses cleanly
  const longText = [
    `系统排查报告 ${STAMP}`,
    ...Array.from({ length: 18 }, (_, i) => `第 ${i + 1} 条诊断日志：检测连接池、索引延迟与任务心跳状态正常。`),
    "```python",
    "def check_pool():",
    "    return {'status': 'ok', 'max_overflow': 20}",
    "```",
    `最终结论：建议将 max_overflow 调至 20 (${STAMP}-END)。`,
  ].join("\n");
  const createdLong = await apiReq("POST", `/api/conversations/${convId}/messages`, { text: longText });
  const longMsg = page.locator(`#msg-${createdLong.seq}`);
  await longMsg.waitFor({ timeout: 5000 });
  await longMsg.locator(".msg-fold.is-closed").waitFor({ timeout: 4000 });
  await longMsg.getByRole("button", { name: /展开全文/ }).click();
  await longMsg.locator(".msg-code-block").waitFor();
  await longMsg.getByRole("button", { name: "收起", exact: true }).click();
  await longMsg.locator(".msg-fold.is-closed").waitFor();
  ok("Long message with code block auto-folds, expands with code block intact, and collapses cleanly");

  // 3. Click "让管家总结" -> pending indicator -> MCP Steward summarizes -> live SSE summary card!
  await longMsg.getByRole("button", { name: "让管家总结" }).click();
  await longMsg.locator(".msg-summary-pending", { hasText: "等待管家总结" }).waitFor({ timeout: 4000 });

  const mine = await mcpCall(tok.token, "list_my_work", {});
  const sreq = mine.steward?.[0]?.summary_requests?.find((x) => x.conversation_id === convId);
  assert(sreq, `Steward did not see summary request in list_my_work: ${JSON.stringify(mine)}`);

  const summaryText = `排查定位连接池上限偏小，建议将 max_overflow 调至 20（${STAMP}）。`;
  const sumRes = await mcpCall(tok.token, "steward_summarize_message", {
    message_id: sreq.message_id,
    summary: summaryText,
    expected_text_revision: sreq.text_revision,
  });
  assert(sumRes.summarized === true, `steward_summarize_message failed: ${JSON.stringify(sumRes)}`);

  // Live SSE updates the bubble into a Steward Summary Cover Card without reloading!
  await longMsg.locator(".msg-summary-card", { hasText: summaryText }).waitFor({ timeout: 5000 });
  ok("Clicking '让管家总结' + MCP steward_summarize_message transforms bubble live via SSE into Steward summary card");

  // 4. Expand original & collapse back to summary & clear summary
  await longMsg.getByRole("button", { name: /展开原文/ }).click();
  await longMsg.locator(".msg-code-block").waitFor();
  assert(await longMsg.innerText().then((t) => t.includes(`${STAMP}-END`)), "expanded original missing tail");
  await longMsg.getByRole("button", { name: "收起为摘要" }).click();
  await longMsg.locator(".msg-summary-card").waitFor();

  await longMsg.hover();
  await longMsg.locator(".msg-actions button[aria-label*='更多操作']").click();
  await page.getByRole("menuitem", { name: "清除管家摘要" }).click();
  await longMsg.locator(".msg-summary-card").waitFor({ state: "detached", timeout: 4000 });
  await longMsg.locator(".msg-fold.is-closed").waitFor({ timeout: 4000 });
  assert.deepEqual(errors, [], `page errors: ${errors.join("; ")}`);
  ok("Expand original, collapse back to summary, and clear summary all work cleanly with zero page errors");

  console.log("ALL 4 LONG-MESSAGE FOLD & STEWARD SUMMARY CHECKS PASSED");
} finally {
  if (prevSteward) {
    try {
      const ctx2 = browser.contexts()[0];
      const page2 = ctx2?.pages()[0];
      if (page2) {
        const csrf = (await ctx2.cookies(BASE)).find((x) => x.name.endsWith("cv_csrf"))?.value ?? "";
        await page2.request.fetch(`${BASE}/api/steward`, {
          method: "PUT",
          headers: { "X-CSRF-Token": csrf },
          data: {
            executor_token_id: prevSteward.executor?.token_id ?? null,
            conversation_ids: (prevSteward.conversations ?? []).map((c) => c.id),
            interval_minutes: prevSteward.interval_minutes ?? 1440,
            actions: prevSteward.actions ?? {},
            preferences: prevSteward.preferences ?? "",
            paused: prevSteward.paused ?? true,
          },
        }).catch(() => {});
        if (tokId) await page2.request.fetch(`${BASE}/api/tokens/${tokId}`, { method: "DELETE", headers: { "X-CSRF-Token": csrf } }).catch(() => {});
        if (convId) await page2.request.fetch(`${BASE}/api/conversations/${convId}`, { method: "DELETE", headers: { "X-CSRF-Token": csrf } }).catch(() => {});
      }
    } catch {
      /* best effort cleanup */
    }
  }
  await browser.close();
}
