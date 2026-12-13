// Recorder tokens end to end: create one in the web UI, write through MCP (JSON-RPC over HTTP, as any
// client would) plus the HTTP upload leg, then check the result in the web UI. Synthetic data only;
// it deletes its conversation and revokes its tokens, also when a check fails.
//   BASE_URL=http://127.0.0.1:18799 ADMIN_PASSWORD=... node recorder-e2e.mjs
import { appDialog, conversationAction } from "./ui-helpers.mjs";
import { chromium } from "playwright";
import crypto from "node:crypto";
import fs from "node:fs/promises";

/** Token rows open on click; details and editors live inside. */
async function openRow(row) {
  const b = row.locator(".token-row");
  if ((await b.getAttribute("aria-expanded")) !== "true") await b.click();
}


const BASE = process.env.BASE_URL ?? "http://127.0.0.1:8080";
const PASSWORD = process.env.ADMIN_PASSWORD;
const SHOTS = process.env.SHOTS_DIR ?? "screenshots";
const sha = (b) => crypto.createHash("sha256").update(b).digest("hex");
let step = 0;
const ok = (msg) => console.log(`✓ ${++step}. ${msg}`);
function assert(c, msg) {
  if (!c) throw new Error(`ASSERTION FAILED: ${msg}`);
}

let rpcId = 0;
async function mcp(token, name, args) {
  const r = await fetch(`${BASE}/mcp`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method: "tools/call", params: { name, arguments: args } }),
  });
  if (r.status !== 200) return { error: `HTTP ${r.status}` };
  const res = (await r.json()).result;
  return res.isError ? { error: res.content.map((c) => c.text).join(" ") } : res.structuredContent;
}

const browser = await chromium.launch();
const context = await browser.newContext({ viewport: { width: 1400, height: 900 }, locale: "zh-CN" });
const page = await context.newPage();
page.on("pageerror", (e) => console.error("page error:", e.message));
page.on("dialog", (d) => d.accept());
const cleanup = { convs: [], tokens: [] };
async function csrf() {
  const c = (await context.cookies(BASE)).find((x) => x.name === "__Host-cv_csrf" || x.name === "cv_csrf");
  return c ? c.value : "";
}
const call = async (method, path, data) =>
  page.request.fetch(`${BASE}${path}`, { method, data, headers: { "X-CSRF-Token": await csrf() } });

async function createToken(name, preset, convTitle) {
  await page.goto(`${BASE}/#/settings/tokens`);
  await page.locator(".settings-page-head").getByRole("button", { name: "创建令牌" }).click(); // the form is its own view
  const form = page.locator(".token-form");
  await form.getByPlaceholder("如 Codex 笔记本").fill(name);
  await form.getByRole("button", { name: preset }).click();
  await form.getByRole("radio", { name: /只限选定的会话/ }).check(); // these checks are about scoped tokens
  if (convTitle) await form.locator("label.check", { hasText: convTitle }).locator("input").check();
  await form.getByRole("button", { name: "创建令牌" }).click();
  await page.locator(".notice", { hasText: name }).waitFor();
  await page.locator(".bot-connect summary").click();
  const token = (await page.locator(".notice .copy-box").innerText()).trim();
  const row = page.locator("[data-token-id]", { hasText: name });
  cleanup.tokens.push(await row.getAttribute("data-token-id"));
  return { token, row };
}

try {
  await page.goto(BASE);
  await page.locator('input[autocomplete="username"]').fill(process.env.ADMIN_USERNAME ?? "admin");
  await page.getByLabel("密码").fill(PASSWORD);
  await page.getByRole("button", { name: "登录" }).click();
  await page.locator(".empty-main h2, .return-head h2").first().waitFor(); // the welcome page, or 继续工作 when tasks are open
  const stamp = new Date().toISOString().slice(5, 19);

  // 1. Recorder token from the web UI, with no conversations.
  const rec = await createToken(`记录员测试 ${stamp}`, "记录员（Recorder）");
  await openRow(rec.row); // details open in the row
  const rowText = await rec.row.innerText();
  assert(rowText.includes("记录员") && rowText.includes("创建会话") && rowText.includes("上传附件"), "permissions shown");
  assert(rowText.includes("0 个会话") && rowText.includes("只获得它自己创建的会话"), "scope says own conversations only");
  assert(Math.abs((Date.parse((await (await call("GET", "/api/tokens")).json()).items.find((t) => t.name === `记录员测试 ${stamp}`).expires_at) - Date.now()) / 86400000 - 30) < 0.1, "30-day expiry");
  await page.screenshot({ path: `${SHOTS}/rec1-token.png`, fullPage: true });
  ok("created a Recorder token in the UI: 0 conversations, may create its own, 30-day expiry, shown once");

  // 2. MCP writes: conversation (retried), upload, note.
  const title = `Grok 秘书记录 ${stamp}`;
  const key = crypto.randomUUID();
  const made = await mcp(rec.token, "create_conversation", { title, description: "背景：周会纪要\n术语：CV = Convault", idempotency_key: key });
  assert(made.saved && made.web_url.endsWith(`#/c/${made.conversation_id}`), JSON.stringify(made));
  cleanup.convs.push(made.conversation_id);
  const again = await mcp(rec.token, "create_conversation", { title, description: "背景：周会纪要\n术语：CV = Convault", idempotency_key: key });
  assert(again.conversation_id === made.conversation_id && again.replayed, "retry returns the same conversation");
  const clash = await mcp(rec.token, "create_conversation", { title: "别的标题", idempotency_key: key });
  assert(/already used/.test(clash.error), "key reuse with different content refused");
  const file = Buffer.concat([Buffer.from("%PDF-1.4\n% 原始文件\n"), crypto.randomBytes(200 * 1024)]);
  const begin = await mcp(rec.token, "begin_attachment_upload", {
    conversation_id: made.conversation_id, filename: "会议附件 原件.pdf", size_bytes: file.length,
    sha256: sha(file), mime_type: "application/pdf", idempotency_key: crypto.randomUUID(),
  });
  assert(begin.upload.method === "PUT" && !begin.upload.chunk_url.includes("cvt_"), "upload instruction has no credential in the URL");
  const notYet = await mcp(rec.token, "complete_attachment_upload", { upload_id: begin.upload_id });
  assert(/NOT stored/.test(notYet.error), "complete before transfer says the file is not stored");
  // Two chunks, as an agent with an HTTP client would send them.
  const half = 100 * 1024;
  for (const [off, part] of [[0, file.subarray(0, half)], [half, file.subarray(half)]]) {
    const put = await fetch(begin.upload.chunk_url.replace("{offset}", String(off)), {
      method: "PUT", body: part, headers: { Authorization: `Bearer ${rec.token}`, "X-Chunk-SHA256": sha(part) },
    });
    assert(put.status === 200, `chunk ${off}: ${put.status}`);
    if (off === 0) {
      const prog = await mcp(rec.token, "get_attachment_upload", { upload_id: begin.upload_id });
      assert(prog.received_bytes === half && prog.file_stored === false, "progress after the first chunk");
    }
  }
  const done = await mcp(rec.token, "complete_attachment_upload", { upload_id: begin.upload_id });
  assert(done.status === "ready" && done.sha256 === sha(file) && done.sha256_matches_declared === true, "server-computed sha256 matches");
  const noteKey = crypto.randomUUID();
  const noteArgs = { conversation_id: made.conversation_id, text: "会议纪要：\n1. 下周三发布\n2. 附件是原始合同", author_label: "Grok", attachment_upload_ids: [begin.upload_id], idempotency_key: noteKey };
  const note = await mcp(rec.token, "append_message", noteArgs);
  const noteAgain = await mcp(rec.token, "append_message", noteArgs);
  assert(note.saved && note.seq === 1 && noteAgain.message_id === note.message_id && noteAgain.replayed, "note saved once");
  ok("MCP: create_conversation (retry → same id, key reuse refused), upload begin → 2 chunk PUTs (progress via get_attachment_upload) → complete (sha256 verified), append_message (retry → same message)");

  // 3. The web UI shows it.
  await page.goto(made.web_url.replace(/^https?:\/\/[^/]+/, BASE));
  await page.locator(".conv-header h2", { hasText: title }).waitFor();
  const msg = page.locator("#msg-1");
  await msg.getByText("1. 下周三发布").waitFor();
  // The name shown is the verified token; what the client calls itself is in 来源, marked unverified.
  assert((await msg.locator(".msg-sender .sender-name").innerText()).includes(`记录员测试 ${stamp}`), "sender shows the token");
  await msg.getByRole("button", { name: /来源详情/ }).click();
  const src = await msg.locator(".source-details").innerText();
  assert(src.includes("提交者（已验证）") && src.includes(`记录员测试 ${stamp}`), src);
  if (src.includes("自称")) assert(src.includes("未验证"), "label marked unverified");
  await msg.getByRole("button", { name: /来源详情/ }).click();
  await msg.locator(".file-card", { hasText: "会议附件 原件.pdf" }).waitFor();
  await page.locator(".context-toggle").click();
  assert((await page.locator(".context-text").innerText()).includes("术语：CV = Convault"), "description shown");
  await page.getByRole("button", { name: "文件", exact: true }).click();
  await page.locator(".file-drawer").getByText("共 1 个文件").waitFor();
  const [dl] = await Promise.all([page.waitForEvent("download"), msg.locator(".file-card").getByRole("link", { name: "下载" }).click()]);
  const got = await fs.readFile(await dl.path());
  assert(sha(got) === sha(file) && dl.suggestedFilename() === "会议附件 原件.pdf", "downloaded original bytes and name");
  await page.screenshot({ path: `${SHOTS}/rec2-conversation.png` });
  ok("web UI: note with “Grok” label + token, description, file card and drawer entry; download is byte-identical");

  // 4. Read/export through the Recorder token: snapshot contains the original.
  const exp = await mcp(rec.token, "prepare_conversation_export", { conversation_id: made.conversation_id, wait_seconds: 60 });
  assert(exp.status === "ready", `export ${exp.status}`);
  const zip = Buffer.from(await (await fetch(exp.download.url)).arrayBuffer());
  assert(sha(zip) === exp.download.sha256 && zip.includes(file.subarray(0, 4096)), "export archive verified and contains the original bytes");
  ok("prepare_conversation_export via the Recorder token: archive sha256 verified, original bytes inside (stored uncompressed)");

  // 5. A read-only token for the same conversation cannot write; others' conversations stay invisible.
  const ro = await createToken(`只读测试 ${stamp}`, "只读 / 导出", title);
  const denied = await mcp(ro.token, "append_message", { conversation_id: made.conversation_id, text: "x", idempotency_key: crypto.randomUUID() });
  assert(/permission/.test(denied.error), "read-only token denied");
  const listed = await mcp(rec.token, "list_conversations", { include_archived: true });
  assert(listed.items.length === 1 && listed.items[0].id === made.conversation_id, "Recorder sees only its own conversation");
  ok("read-only token: write refused (permission); Recorder lists only the conversation it created");

  // 6. Revoke in the UI: a pending upload and later calls fail.
  const pending = await mcp(rec.token, "begin_attachment_upload", { conversation_id: made.conversation_id, filename: "later.bin", size_bytes: 5, idempotency_key: crypto.randomUUID() });
  await page.goto(`${BASE}/#/settings/tokens`);
  await openRow(page.locator("[data-token-id]", { hasText: `记录员测试 ${stamp}` }));
  await page.locator("[data-token-id]", { hasText: `记录员测试 ${stamp}` }).getByRole("button", { name: "吊销" }).click();
  await appDialog(page, "accept");
  await page.locator(".token-inactive > summary").click(); // revoked tokens fold away
  await page.locator("[data-token-id]", { hasText: `记录员测试 ${stamp}` }).getByText("已吊销").waitFor();
  const late = await fetch(pending.upload.chunk_url.replace("{offset}", "0"), { method: "PUT", body: Buffer.from("hello"), headers: { Authorization: `Bearer ${rec.token}` } });
  assert(late.status === 401, `PUT after revoke → ${late.status}`);
  assert((await mcp(rec.token, "append_message", noteArgs)).error === "HTTP 401", "MCP after revoke → 401");
  ok("revoked in the UI → pending upload PUT 401, MCP 401");

  console.log(`ALL ${step} CHECKS PASSED`);
} catch (e) {
  await page.screenshot({ path: `${SHOTS}/recorder-failure.png` }).catch(() => {});
  throw e;
} finally {
  for (const id of cleanup.tokens) if (id) await call("DELETE", `/api/tokens/${id}`).catch(() => {});
  for (const id of cleanup.convs) await call("DELETE", `/api/conversations/${id}`).catch(() => {});
  console.log(`cleanup: deleted ${cleanup.convs.length} test conversation(s), revoked ${cleanup.tokens.length} test token(s)`);
  await browser.close();
}
