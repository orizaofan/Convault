// End-to-end multi-bot collaboration test over live /mcp Streamable HTTP + real Chromium SSE tab:
// 1. Coordinator bot (grok-coord) creates conversation, uploads spec.md, assigns work item to codex-exec
// 2. Open Web UI tab receives live SSE updates as codex-exec claims, reports progress, and asks a question
// 3. Web admin answers directly in the browser UI -> codex-exec claims Round 2, uploads v1, writes handoff, submits result
// 4. grok-coord hands off to qlin-exec (initially 0 conversation grants) -> qlin-exec syncs incrementally via sync_conversation,
//    uploads v2 revising v1, submits Round 2 -> Web UI shows live Round 2 result + revision badge without reload!
import { chromium } from "playwright";
import crypto from "node:crypto";

const BASE = process.env.BASE_URL ?? "http://127.0.0.1:18809";
const PASSWORD = process.env.ADMIN_PASSWORD;
const STAMP = "MB" + crypto.randomBytes(3).toString("hex").toUpperCase();

let step = 0;
const ok = (msg) => console.log(`✓ ${++step}. ${msg}`);
function assert(cond, msg) {
  if (!cond) throw new Error(`ASSERTION FAILED: ${msg}`);
}

class McpBot {
  constructor(name, token) {
    this.name = name;
    this.token = token;
    this.sessionId = null;
    this.reqId = 1;
  }

  async rpc(method, params = {}) {
    const headers = {
      Authorization: `Bearer ${this.token}`,
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "User-Agent": "convault-multi-bot-e2e/1.0",
    };
    if (this.sessionId) headers["Mcp-Session-Id"] = this.sessionId;
    const res = await fetch(`${BASE}/mcp`, {
      method: "POST",
      headers,
      body: JSON.stringify({ jsonrpc: "2.0", id: this.reqId++, method, params }),
    });
    const raw = await res.text();
    assert(res.ok, `${this.name} MCP ${method} HTTP ${res.status}: ${raw}`);
    const sid = res.headers.get("mcp-session-id");
    if (sid) this.sessionId = sid;
    const ct = res.headers.get("content-type") || "";
    if (ct.includes("text/event-stream")) {
      const dataLine = raw
        .split(/\r?\n/)
        .filter((l) => l.startsWith("data:"))
        .map((l) => l.slice(5).trim())
        .pop();
      return JSON.parse(dataLine);
    }
    return JSON.parse(raw);
  }

  async init() {
    await this.rpc("initialize", {
      protocolVersion: "2025-03-26",
      capabilities: {},
      clientInfo: { name: this.name, version: "1.0" },
    });
    const headers = {
      Authorization: `Bearer ${this.token}`,
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "User-Agent": "convault-multi-bot-e2e/1.0",
    };
    if (this.sessionId) headers["Mcp-Session-Id"] = this.sessionId;
    await fetch(`${BASE}/mcp`, {
      method: "POST",
      headers,
      body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
    });
  }

  async call(name, args = {}) {
    const out = await this.rpc("tools/call", { name, arguments: args });
    assert(!out.error, `${this.name} ${name} JSON-RPC error: ${JSON.stringify(out.error)}`);
    const result = out.result;
    assert(!result?.isError, `${this.name} ${name} tool error: ${JSON.stringify(result)}`);
    if (result?.structuredContent) return result.structuredContent;
    const txt = result?.content?.find((c) => c.type === "text")?.text;
    return txt ? JSON.parse(txt) : result;
  }

  async uploadFile(conversationId, filename, contentStr, mimeType, key) {
    const buf = Buffer.from(contentStr, "utf8");
    const sha = crypto.createHash("sha256").update(buf).digest("hex");
    const beg = await this.call("begin_attachment_upload", {
      conversation_id: conversationId,
      filename,
      size_bytes: buf.length,
      mime_type: mimeType,
      sha256: sha,
      idempotency_key: key,
    });
    assert(beg.upload_id, `${this.name} begin_attachment_upload failed: ${JSON.stringify(beg)}`);
    const chunkUrl = beg.upload.chunk_url.replace("{offset}", "0");
    const rel = chunkUrl.slice(chunkUrl.indexOf("/api/"));
    const put = await fetch(`${BASE}${rel}`, {
      method: "PUT",
      headers: { ...beg.upload.headers, "Content-Length": String(buf.length) },
      body: buf,
    });
    const putBody = await put.text();
    assert(put.ok, `${this.name} chunk PUT failed: ${put.status} ${putBody}`);
    const fin = await this.call("complete_attachment_upload", {
      upload_id: beg.upload_id,
      sha256: sha,
    });
    assert(fin.file_stored === true, `${this.name} complete upload failed: ${JSON.stringify(fin)}`);
    return beg.upload_id;
  }
}

const browser = await chromium.launch({ headless: true });
const cleanupTokens = [];
let convId = null;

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

  const tok = (await ctx.cookies(BASE)).find((x) => x.name === "__Host-cv_csrf" || x.name === "cv_csrf")?.value ?? "";
  const apiPost = async (path, data) => {
    const r = await page.request.fetch(`${BASE}${path}`, { method: "POST", data, headers: { "X-CSRF-Token": tok } });
    const txt = await r.text();
    assert(r.ok(), `POST ${path} failed: ${r.status()} ${txt}`);
    return JSON.parse(txt);
  };

  // Provision 3 independent bots matching production roster
  const grokTok = await apiPost("/api/tokens", {
    name: `grok-e2e-${STAMP}`,
    scope: "all_but_private",
    conversation_ids: [],
    permissions: ["read", "export", "create_conversations", "append_messages", "upload_attachments", "manage_work"],
    expires_in_days: 1,
  });
  const codexTok = await apiPost("/api/tokens", {
    name: `codex-e2e-${STAMP}`,
    scope: "all_but_private",
    conversation_ids: [],
    permissions: ["read", "export", "create_conversations", "append_messages", "upload_attachments", "execute_work"],
    expires_in_days: 1,
  });
  const qlinTok = await apiPost("/api/tokens", {
    name: `qlin-e2e-${STAMP}`,
    conversation_ids: [],
    permissions: ["read", "export", "create_conversations", "append_messages", "upload_attachments", "execute_work"],
    expires_in_days: 1,
  });
  cleanupTokens.push(grokTok.id, codexTok.id, qlinTok.id);

  const grok = new McpBot("grok", grokTok.token);
  const codex = new McpBot("codex", codexTok.token);
  const qlin = new McpBot("qlin", qlinTok.token);
  await Promise.all([grok.init(), codex.init(), qlin.init()]);

  // 1. Grok creates conversation, uploads spec, creates work item assigned to codex
  const created = await grok.call("create_conversation", {
    title: `多Bot实时协作-${STAMP}`,
    description: "验证 Grok -> Codex -> 人工回答 -> Qlin 修订全链路",
    idempotency_key: `conv-${STAMP}-0001`,
  });
  convId = created.conversation_id;
  const specUpId = await grok.uploadFile(convId, "spec.md", `# Spec ${STAMP}\n`, "text/markdown", `spec-${STAMP}-0001`);
  const specMsg = await grok.call("append_message", {
    conversation_id: convId,
    text: `原始需求文档 spec.md (${STAMP})`,
    attachment_upload_ids: [specUpId],
    idempotency_key: `msg-spec-${STAMP}-0001`,
  });
  const msgsRes = await (await page.request.fetch(`${BASE}/api/conversations/${convId}/messages`)).json();
  const specAttId = msgsRes.items[0].attachments[0].id;

  // Open conversation in Chromium and wait for SSE connection
  await page.goto(`${BASE}/#/c/${convId}`, { waitUntil: "networkidle" });
  await page.locator(".msg", { hasText: `原始需求文档 spec.md (${STAMP})` }).waitFor();

  const wi = await grok.call("create_work_item", {
    conversation_id: convId,
    title: `协同脚本-${STAMP}`,
    instructions: "根据 spec.md 实现两轮迭代。",
    material_ids: [specMsg.message_id, specAttId],
    executor: `codex-e2e-${STAMP}`,
    idempotency_key: `wi-${STAMP}-0001`,
  });
  const wid = wi.work_item.work_item_id;
  // Live SSE delivers task instruction message to open browser tab without reload
  await page.locator(".msg", { hasText: "根据 spec.md 实现两轮迭代" }).waitFor({ timeout: 4000 });
  ok("Coordinator bot created conversation, uploaded spec, and dispatched work item (seen live via SSE)");

  // 2. Codex reports capacity, claims, syncs incrementally, asks question -> live question appears in browser
  await codex.call("report_executor_status", {
    status: {
      convault_executor_status: 1,
      host_id: "aa".repeat(16),
      host_label: "codex-e2e-host",
      runtime: "e2e",
      capabilities: ["text", "python"],
      max_concurrent: 2,
      host_max_concurrent: 2,
      measurements: { cpu_count: 2, memory_limit_bytes: 2 * 1024 ** 3, usable_memory_bytes: 1500 * 1024 ** 2, disk_free_bytes: 10 * 1024 ** 3 },
      workload: { running_jobs: 0, slots: 2 },
    },
  });
  const cl1 = await codex.call("claim_work_item", { work_item_id: wid, idempotency_key: `cl1-${STAMP}-0001` });
  assert(cl1.claimed === true, "codex claim 1 failed");
  // Check the running ring in the chat, sidebar and inspector.
  const liveBubble = page.locator(".live-work-stack").getByRole("button", { name: new RegExp(`codex-e2e-${STAMP}`) });
  await liveBubble.waitFor({ timeout: 5000 });
  await liveBubble.locator('svg.character[data-state="orbit"]').waitFor({ timeout: 4000 });
  await page.locator(`.sidebar a[href="#/c/${convId}"] .conv-work-pill.running .task-progress[data-symbol=dot] .task-orbit circle:last-child`).waitFor({ timeout: 5000 });
  await liveBubble.click();
  await page.locator(".work-title-row .work-status.in_progress[data-symbol=dot] .task-orbit circle:last-child").waitFor({ timeout: 4000 });
  await page.locator('.work-title-row svg.character[data-state="orbit"]').waitFor({ timeout: 4000 });
  await page.getByRole("button", { name: "关闭任务面板", exact: true }).click();
  const sync1 = await codex.call("sync_conversation", { conversation_id: convId, since_seq: 0 });
  assert(sync1.new_messages.length >= 2, `codex sync_conversation missing messages: ${JSON.stringify(sync1)}`);
  const qText = `需要兼容 Python 3.12 吗？(${STAMP})`;
  await codex.call("request_user_input", { run_id: cl1.run_id, question: qText, idempotency_key: `ask-${STAMP}-0001` });
  const qMsg = page.locator(".msg", { hasText: qText });
  await qMsg.waitFor({ timeout: 4000 });
  await liveBubble.waitFor({ state: "detached", timeout: 4000 });
  await qMsg.getByRole("button", { name: "回复这个问题" }).waitFor();
  ok("Codex claimed task (running rings updated via SSE), synced incrementally, and asked question");

  // 3. Admin answers directly in browser UI -> Codex resumes, writes handoff, submits v1
  await qMsg.getByRole("button", { name: "回复这个问题" }).click();
  await page.getByRole("group", { name: "正在回复问题" }).waitFor();
  await page.getByLabel("消息内容").fill(`是的，兼容 Python 3.12 (${STAMP})`);
  // The optimistic message can appear before the server makes the task claimable.
  const [answer] = await Promise.all([
    page.waitForResponse(r => r.request().method() === "POST" &&
      new URL(r.url()).pathname === `/api/work-items/${wid}/inputs`),
    page.getByLabel("消息内容").press("Enter"),
  ]);
  assert(answer.ok(), `answer was not accepted: HTTP ${answer.status()}`);
  await page.locator(".msg", { hasText: `是的，兼容 Python 3.12 (${STAMP})` }).waitFor();

  const cl2 = await codex.call("claim_work_item", { work_item_id: wid, idempotency_key: `cl2-${STAMP}-0001` });
  assert(cl2.attempt === 2, `expected attempt 2, got ${cl2.attempt}`);
  const v1UpId = await codex.uploadFile(convId, "tool.py", `print("v1-${STAMP}")\n`, "text/x-python", `v1-${STAMP}-0001`);
  await codex.call("write_handoff_note", {
    run_id: cl2.run_id,
    facts: [{ text: "需求见 spec.md", sources: [specAttId] }],
    suggestions: [{ text: "下一轮补充参数校验" }],
  });
  const sub1 = await codex.call("submit_work_result", {
    run_id: cl2.run_id,
    summary: `第一轮 tool.py 已交付 (${STAMP})`,
    upload_ids: [v1UpId],
    idempotency_key: `sub1-${STAMP}-0001`,
  });
  const v1AttId = sub1.files[0].attachment_id;
  await page.locator(".msg", { hasText: `第一轮 tool.py 已交付 (${STAMP})` }).waitFor({ timeout: 4000 });
  ok("Web admin answered in UI; Codex resumed, wrote handoff, and delivered Round 1 live via SSE");

  // 4. Grok hands off to Qlin (initially 0 grants) -> Qlin syncs & delivers v2 revising v1
  await grok.call("continue_work_item", {
    work_item_id: wid,
    executor: `qlin-e2e-${STAMP}`,
    text: `交由 qlin 补充参数校验 (${STAMP})`,
    material_ids: [v1AttId],
    idempotency_key: `cont-${STAMP}-0001`,
  });
  const qlinMine = await qlin.call("list_my_work", {});
  assert(qlinMine.items.some((x) => x.work_item_id === wid), `qlin did not receive reassigned task: ${JSON.stringify(qlinMine)}`);
  const cl3 = await qlin.call("claim_work_item", { work_item_id: wid, idempotency_key: `cl3-${STAMP}-0001` });
  assert(cl3.attempt === 3 && cl3.context.resume.handoff_note, "qlin missing handoff context");
  const sync2 = await qlin.call("sync_conversation", { conversation_id: convId, since_seq: sync1.next_since_seq });
  assert(sync2.new_messages.length >= 3, `qlin incremental sync missing intermediate turns: ${JSON.stringify(sync2)}`);

  const v2UpId = await qlin.uploadFile(convId, "tool.py", `print("v2-validated-${STAMP}")\n`, "text/x-python", `v2-${STAMP}-0001`);
  await qlin.call("submit_work_result", {
    run_id: cl3.run_id,
    summary: `第二轮 tool.py 修订版已交付 (${STAMP})`,
    upload_ids: [v2UpId],
    revisions: [{ upload_id: v2UpId, revises_attachment_id: v1AttId, change_note: "补充参数校验" }],
    idempotency_key: `sub2-${STAMP}-0001`,
  });

  const round2Msg = page.locator(".msg", { hasText: `第二轮 tool.py 修订版已交付 (${STAMP})` });
  await round2Msg.waitFor({ timeout: 4000 });
  await round2Msg.locator(".file-card", { hasText: "tool.py" }).getByRole("button", { name: "版本" }).waitFor();
  ok("Qlin inherited scoped access, synced incrementally, and delivered Round 2 revision (live 版本 button in Web UI)");

  assert(errors.length === 0, `page errors: ${errors.join("; ")}`);
  console.log("ALL 4 MULTI-BOT LIVE COLLABORATION CHECKS PASSED");
} finally {
  // Clean up test conversation & tokens cleanly
  try {
    const ctxClean = await browser.newContext({ locale: "zh-CN" });
    const pClean = await ctxClean.newPage();
    await pClean.goto(BASE, { waitUntil: "networkidle" });
    await pClean.locator('input[autocomplete="username"]').fill(process.env.ADMIN_USERNAME ?? "admin");
    await pClean.getByLabel("密码").fill(PASSWORD);
    await pClean.getByRole("button", { name: "登录" }).click();
    await pClean.locator(".sidebar").waitFor();
    const csrf = (await ctxClean.cookies(BASE)).find((x) => x.name === "__Host-cv_csrf" || x.name === "cv_csrf")?.value ?? "";
    if (convId) {
      await pClean.request.fetch(`${BASE}/api/conversations/${convId}`, { method: "DELETE", headers: { "X-CSRF-Token": csrf } });
    }
    for (const tid of cleanupTokens) {
      await pClean.request.fetch(`${BASE}/api/tokens/${tid}`, { method: "DELETE", headers: { "X-CSRF-Token": csrf } });
    }
    await ctxClean.close();
  } catch {
    /* ignore cleanup error */
  }
  await browser.close();
}
