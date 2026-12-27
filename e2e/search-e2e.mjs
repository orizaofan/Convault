// Search (web + MCP) and 授权给智能体 end to end, with synthetic fixtures and two temporary tokens.
// Every fixture carries a random stamp, and cross-conversation queries include it, so results never
// show other data on a real deployment; 1–2 character queries are scoped to the test conversation.
// Deletes its conversations and revokes its tokens at the end, also when a check fails.
//   BASE_URL=... ADMIN_PASSWORD=... [SHOTS_DIR=...] node search-e2e.mjs
import { chromium } from "playwright";
import crypto from "node:crypto";
import zlib from "node:zlib";

const BASE = process.env.BASE_URL ?? "http://127.0.0.1:8080";
const PASSWORD = process.env.ADMIN_PASSWORD;
const SHOTS = process.env.SHOTS_DIR; // screenshots only when set
const sha = (b) => crypto.createHash("sha256").update(b).digest("hex");
const STAMP = "T" + crypto.randomBytes(3).toString("hex").toUpperCase();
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

// Minimal ZIP reader (stored or deflated entries) for checking the export archive.
function unzip(buf) {
  const out = {};
  let eocd = buf.length - 22;
  while (buf.readUInt32LE(eocd) !== 0x06054b50) eocd--;
  let p = buf.readUInt32LE(eocd + 16);
  for (let i = 0, n = buf.readUInt16LE(eocd + 10); i < n; i++) {
    const method = buf.readUInt16LE(p + 10), size = buf.readUInt32LE(p + 20), nl = buf.readUInt16LE(p + 28);
    const el = buf.readUInt16LE(p + 30), cl = buf.readUInt16LE(p + 32), off = buf.readUInt32LE(p + 42);
    const name = buf.subarray(p + 46, p + 46 + nl).toString();
    const start = off + 30 + buf.readUInt16LE(off + 26) + buf.readUInt16LE(off + 28);
    const data = buf.subarray(start, start + size);
    out[name] = method === 8 ? zlib.inflateRawSync(data) : data;
    p += 46 + nl + el + cl;
  }
  return out;
}

const browser = await chromium.launch();
const context = await browser.newContext({ viewport: { width: 1400, height: 900 }, locale: "zh-CN" });
const page = await context.newPage();
page.on("pageerror", (e) => console.error("page error:", e.message));
page.on("dialog", (d) => d.accept());
const cleanup = { convs: [], tokens: [] };
const csrf = async () => (await context.cookies(BASE)).find((x) => x.name === "__Host-cv_csrf" || x.name === "cv_csrf")?.value ?? "";
const call = async (method, path, data) => page.request.fetch(`${BASE}${path}`, { method, data, headers: { "X-CSRF-Token": await csrf() } });
const json = async (method, path, data) => {
  const r = await call(method, path, data);
  assert(r.ok(), `${method} ${path}: ${r.status()} ${await r.text()}`);
  return r.json();
};
async function newConv(title) {
  const c = await json("POST", "/api/conversations", { title });
  cleanup.convs.push(c.id);
  return c;
}
const sendMsg = (cid, text, attachment_ids = []) => json("POST", `/api/conversations/${cid}/messages`, { text, attachment_ids });
async function uploadFile(cid, name, bytes) {
  const r = await page.request.post(`${BASE}/api/conversations/${cid}/uploads?filename=${encodeURIComponent(name)}`, {
    data: bytes, headers: { "X-CSRF-Token": await csrf(), "Content-Type": "application/pdf" },
  });
  assert(r.status() === 201, `upload ${r.status()}`);
  return r.json();
}
const results = () => page.locator(".result-list > li");
const isSearch = (url) => new URL(url).pathname === "/api/search";
// Type a query and wait for ITS response (cached: the page restores it without a request).
async function searchFor(q, { cached = false } = {}) {
  const resp = cached ? null : page.waitForResponse((r) => isSearch(r.url()) && new URL(r.url()).searchParams.get("q") === q);
  await page.getByLabel("搜索关键词").fill(q);
  if (resp) await resp;
  await page.locator(".search-results").getByText(/条结果|没有找到|加载更多结果/).first().waitFor();
}

try {
  await page.goto(BASE);
  await page.locator('input[autocomplete="username"]').fill(process.env.ADMIN_USERNAME ?? "admin");
  await page.getByLabel("密码").fill(PASSWORD);
  await page.getByRole("button", { name: "登录" }).click();
  await page.locator(".empty-main h2, .return-head h2").first().waitFor(); // the welcome page, or 继续工作 when tasks are open

  // ------------------------------------------------------------ fixtures
  const A = await newConv(`检索演示 ${STAMP}`);
  await json("PATCH", `/api/conversations/${A.id}`, { description: `术语：CV = Convault\n联系人：王五（合同审核）${STAMP}` });
  const first = await sendMsg(A.id, `最早的消息：项目启动 ${STAMP} 采购合同初稿`);
  for (let i = 0; i < 109; i++) await sendMsg(A.id, `填充消息 ${String(i).padStart(3, "0")} ${STAMP}`);
  const html = await sendMsg(A.id, `<script>window.__xss=1</script><b>粗体</b> <img src=x onerror="window.__xss=2"> 合同 ${STAMP}`);
  const mixed = await sendMsg(A.id, `Convault发布 v1.2 已完成 100% ${STAMP}`);
  const pdf1 = Buffer.from(`%PDF-1.4 first ${STAMP}`), pdf2 = Buffer.from(`%PDF-1.4 second ${STAMP}`);
  const f1 = await uploadFile(A.id, `合同-${STAMP}.pdf`, pdf1);
  const m1 = await sendMsg(A.id, "第一版", [f1.id]);
  const f2 = await uploadFile(A.id, `合同-${STAMP}.pdf`, pdf2);
  const m2 = await sendMsg(A.id, "第二版", [f2.id]);
  const B = await newConv(`归档会话 ${STAMP}`);
  await sendMsg(B.id, `归档里的合同 ${STAMP}`);
  await json("PATCH", `/api/conversations/${B.id}`, { archived: true });
  ok(`fixtures (stamp ${STAMP}): ${m2.seq} messages incl. HTML-like text, mixed text, punctuation, 2× “合同-${STAMP}.pdf”, description, archived conversation`);

  // ------------------------------------------------------------ search page
  await page.getByRole("link", { name: "搜索", exact: true }).first().click();
  await page.getByLabel("搜索关键词").waitFor();
  await searchFor(`合同 ${STAMP}`);
  const types = await results().locator(".pill").allInnerTexts();
  assert(types.length === 5 && types.filter((t) => t === "附件").length === 2 && types.includes("会话说明"), `5 results: ${types}`);
  await page.getByLabel("包含已归档会话").check();
  await page.locator(".result-group", { hasText: "（已归档）" }).waitFor();
  assert((await results().count()) === 6, "archived conversation included on request");
  await page.getByLabel("包含已归档会话").uncheck();
  await page.waitForFunction(() => document.querySelectorAll(".result-list > li").length === 5);
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/search1-results.png` });
  ok("合同 + stamp: 2 messages, 2 attachments, 1 description; archived only with 包含已归档会话");

  const htmlItem = results().filter({ hasText: "window.__xss" });
  const shown = await htmlItem.locator(".result-excerpt").innerText();
  // The excerpt window starts 50 characters before the first match, so it begins inside the </script> tag.
  assert(shown.startsWith("…") && shown.includes(`<b>粗体</b> <img src=x onerror="window.__xss=2"> 合同 ${STAMP}`), `HTML-like text shown literally: ${shown}`);
  assert((await htmlItem.locator(".result-excerpt script, .result-excerpt b, .result-excerpt img").count()) === 0, "no stored markup rendered");
  assert((await htmlItem.locator("mark").allInnerTexts()).join("|") === `合同|${STAMP}`, "matches highlighted with <mark>");
  assert(await page.evaluate(() => window.__xss === undefined), "no script ran");
  ok("HTML-like message: shown as text, only <mark> highlights, nothing executed");

  await searchFor(`CONVAULT发布 ${STAMP}`);
  assert((await results().count()) === 1 && (await results().first().innerText()).includes("v1.2"), "mixed Chinese/English, case-insensitive");
  await searchFor(`100% ${STAMP}`);
  assert((await results().count()) === 1, "% is literal");
  await searchFor(`"项目启动 ${STAMP}"`);
  assert((await results().count()) === 1, "quoted phrase");
  await searchFor(`不存在的词 ${STAMP}`);
  await page.getByText("没有找到匹配的结果").waitFor();
  ok("CONVAULT发布 (mixed, any case), 100% (literal), quoted phrase, empty state");

  // Short Chinese queries, scoped to the test conversation.
  await page.goto(`${BASE}/#/search?c=${A.id}&q=${encodeURIComponent("合")}`);
  await page.locator(".result-list").waitFor();
  const scoped = await results().count();
  assert(scoped >= 5 && (await page.getByLabel("搜索范围").inputValue()) === A.id, `1-character query in one conversation: ${scoped}`);
  await page.getByLabel("搜索关键词").fill("合同");
  await page.waitForFunction(() => [...document.querySelectorAll(".result-excerpt mark")].some((m) => m.textContent === "合同"));
  ok(`单字 “合” and “合同” inside the conversation: ${scoped} results, scope 仅当前会话 preselected via URL`);

  // Pagination.
  await page.goto(`${BASE}/#/search`);
  await searchFor(`填充消息 ${STAMP}`);
  assert((await results().count()) === 20, "first page 20");
  await page.getByRole("button", { name: "加载更多结果" }).click();
  await page.waitForFunction(() => document.querySelectorAll(".result-list > li").length === 40);
  ok("pagination: 20 → 加载更多结果 → 40 of 109");

  // IME: nothing is sent while composing.
  const sentQ = [];
  const count = (req) => isSearch(req.url()) && sentQ.push(new URL(req.url()).searchParams.get("q"));
  page.on("request", count);
  const box = page.getByLabel("搜索关键词");
  await box.dispatchEvent("compositionstart");
  await box.fill(`cai'gou`);
  await box.fill(`采购 ${STAMP}`);
  await page.waitForTimeout(900);
  assert(sentQ.length === 0, `requests while composing: ${sentQ}`);
  await box.dispatchEvent("compositionend");
  await page.waitForFunction(() => document.querySelectorAll(".result-list > li").length === 1);
  await page.waitForTimeout(500);
  page.off("request", count);
  assert(JSON.stringify(sentQ) === JSON.stringify([`采购 ${STAMP}`]), `requests after composition: ${sentQ}`);
  ok(`IME: no request during composition (pinyin “cai'gou” never searched), exactly one for “采购 …” after compositionend`);

  // A slow response for an older query never replaces the newer results.
  await page.route((u) => u.pathname === "/api/search", async (route) => {
    if (decodeURIComponent(route.request().url()).includes("慢查询")) await new Promise((r) => setTimeout(r, 2000));
    await route.continue();
  });
  await box.fill(`慢查询 ${STAMP}`);
  await page.waitForTimeout(500); // the slow request is now in flight
  await box.fill(`Convault发布 ${STAMP}`);
  await page.waitForFunction(() => document.querySelectorAll(".result-list > li").length === 1);
  await page.waitForTimeout(2500); // the slow response arrives
  assert((await results().count()) === 1 && (await results().first().innerText()).includes("v1.2"), "stale response ignored");
  await page.unrouteAll({ behavior: "wait" });
  // Error state with retry.
  let failOnce = true;
  await page.route((u) => u.pathname === "/api/search", (route) => (failOnce ? ((failOnce = false), route.fulfill({ status: 500, body: '{"detail":"boom"}' })) : route.continue()));
  await box.fill(`错误重试 ${STAMP}`);
  await page.getByText("搜索失败").waitFor();
  await page.getByRole("button", { name: "重试" }).click();
  await page.getByText("没有找到匹配的结果").waitFor();
  await page.unrouteAll({ behavior: "wait" });
  ok("older slow response ignored (newer results kept); server error shows 搜索失败 + 重试");

  // ------------------------------------------------------------ open results
  await page.goto(`${BASE}/#/search`);
  await searchFor(`合同 ${STAMP}`, { cached: true });
  await results().filter({ hasText: "项目启动" }).locator("a").click();
  await page.locator(`#msg-${first.seq}.highlight`).waitFor({ timeout: 15000 });
  assert(page.url().endsWith(`#/c/${A.id}/m/${first.seq}`), page.url());
  assert(await page.locator(`#msg-${first.seq}`).isVisible(), "located message visible");
  assert((await page.locator(".msg").count()) > 100, "older history loaded to reach #1");
  ok(`message result → conversation opened at #${first.seq} (history loaded from the latest 40 back to the oldest), highlighted`);
  await page.goBack();
  await page.waitForFunction(() => document.querySelectorAll(".result-list > li").length === 5);
  assert((await page.getByLabel("搜索关键词").inputValue()) === `合同 ${STAMP}`, "query restored");
  ok("Back: same query and 5 results restored");

  const atts = results().filter({ has: page.locator(".pill", { hasText: "附件" }) });
  const hrefs = await atts.locator("a.result").evaluateAll((as) => as.map((a) => a.getAttribute("href")));
  assert(hrefs.length === 2 && hrefs[0] === `#/c/${A.id}/m/${m2.seq}/a/${f2.id}` && hrefs[1] === `#/c/${A.id}/m/${m1.seq}/a/${f1.id}`, `duplicate names distinguishable: ${hrefs}`);
  await atts.nth(1).locator("a.result").click();
  await page.locator(`#att-${f1.id}.att-highlight`).waitFor();
  assert((await page.locator(`#msg-${m1.seq}`).innerText()).includes("第一版"), "the older copy's message");
  ok(`duplicate filenames: two results with distinct attachment/message ids; the older one opens #${m1.seq} with that file highlighted`);
  await page.goBack();
  await results().filter({ has: page.locator(".pill", { hasText: "会话说明" }) }).locator("a").click();
  await page.locator(".context-bar.flash .context-text", { hasText: "王五" }).waitFor();
  ok("description result → 会话说明 expanded and highlighted");

  // From a conversation: 搜索 preselects it.
  await page.locator(".header-actions").getByRole("link", { name: "搜索" }).click();
  await page.getByLabel("搜索关键词").waitFor();
  assert((await page.getByLabel("搜索范围").inputValue()) === A.id, "scope preselected");
  ok("conversation header 搜索 → 仅当前会话");

  // ------------------------------------------------------------ phone
  const phone = await context.newPage();
  await phone.setViewportSize({ width: 390, height: 844 });
  await phone.goto(`${BASE}/#/`);
  await phone.getByRole("link", { name: "搜索", exact: true }).first().click();
  await phone.getByLabel("搜索关键词").fill(`Convault发布 ${STAMP}`);
  await phone.locator(".result-list > li").first().waitFor();
  const overflow = await phone.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  assert(overflow <= 1, `no horizontal scroll on the phone (${overflow}px)`);
  if (SHOTS) await phone.screenshot({ path: `${SHOTS}/search2-phone.png` });
  await phone.locator(".result-list a").first().click();
  await phone.locator(`#msg-${mixed.seq}.highlight`).waitFor();
  await phone.goBack();
  await phone.locator(".result-list > li").first().waitFor();
  await phone.close();
  ok("phone (390 px): search entry on the list view, results without horizontal scroll, open result, back");

  // ------------------------------------------------------------ handoff with two temporary tokens
  const rec = await json("POST", "/api/tokens", { name: `交接记录员 ${STAMP}`, conversation_ids: [], expires_in_days: 1,
    permissions: ["read", "export", "create_conversations", "append_messages", "upload_attachments"] });
  cleanup.tokens.push(rec.id);
  const made = await mcp(rec.token, "create_conversation", { title: `交接资料 ${STAMP}`, idempotency_key: crypto.randomUUID() });
  assert(made.saved, JSON.stringify(made));
  cleanup.convs.push(made.conversation_id);
  const fileBytes = Buffer.concat([Buffer.from(`原始附件 ${STAMP}\n`), crypto.randomBytes(4096)]);
  const begin = await mcp(rec.token, "begin_attachment_upload", { conversation_id: made.conversation_id, filename: `交接附件-${STAMP}.bin`,
    size_bytes: fileBytes.length, sha256: sha(fileBytes), idempotency_key: crypto.randomUUID() });
  const put = await fetch(begin.upload.chunk_url.replace("{offset}", "0"), { method: "PUT", body: fileBytes, headers: { Authorization: `Bearer ${rec.token}` } });
  assert(put.status === 200, `chunk ${put.status}`);
  assert((await mcp(rec.token, "complete_attachment_upload", { upload_id: begin.upload_id })).status === "ready", "upload ready");
  const note = await mcp(rec.token, "append_message", { conversation_id: made.conversation_id, text: `交接说明：请核对采购合同第三条 ${STAMP}`,
    attachment_upload_ids: [begin.upload_id], author_label: "Grok", idempotency_key: crypto.randomUUID() });
  assert(note.saved && note.attachments[0].sha256 === sha(fileBytes), "note with attachment saved");
  ok("Recorder token: created the conversation, saved a Chinese note and a 4 KB attachment (sha256 verified)");

  const other = await newConv(`读者原有会话 ${STAMP}`);
  const reader = await json("POST", "/api/tokens", { name: `交接读者 ${STAMP}`, conversation_ids: [other.id], expires_in_days: 7, permissions: ["read", "export"] });
  cleanup.tokens.push(reader.id);
  const before = (await json("GET", "/api/tokens")).items.find((t) => t.id === reader.id);
  assert((await mcp(reader.token, "search_content", { query: `交接 ${STAMP}` })).items.length === 0, "reader cannot find it");
  assert(/not found/.test((await mcp(reader.token, "get_conversation", { conversation_id: made.conversation_id })).error), "reader cannot open it");
  ok("separate read/export token: search finds nothing, get_conversation → not found");

  await page.goto(`${BASE}/#/c/${made.conversation_id}`);
  await page.locator(".conv-header h2", { hasText: `交接资料 ${STAMP}` }).waitFor();
  await page.getByRole("button", { name: "导出 / 智能体" }).click();
  const hand = page.locator("section.handoff");
  await hand.getByLabel("选择令牌").selectOption(rec.id);
  await hand.getByText(/^访问此会话：已可访问/).waitFor();
  assert(!(await hand.getByRole("button", { name: "授权给智能体" }).count()), "Recorder (write) token not grantable here");
  await hand.getByLabel("选择令牌").selectOption(reader.id);
  const card = hand.locator(".token-card");
  await card.getByText("尚未授权").waitFor();
  const cardText = await card.innerText();
  assert(cardText.includes(`交接读者 ${STAMP}`) && cardText.includes("读取、导出") && cardText.includes("有效期至"), `card: ${cardText}`);
  await card.getByRole("button", { name: "授权给智能体" }).click();
  const confirmText = await card.locator(".confirm-box").innerText();
  assert(confirmText.includes(made.conversation_id) && confirmText.includes(`交接读者 ${STAMP}`) && confirmText.includes("只添加这一个会话"), confirmText);
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/handoff1-confirm.png` });
  await card.getByRole("button", { name: "确认授权" }).click();
  await hand.getByText(`已授权令牌「交接读者 ${STAMP}」访问此会话`).waitFor();
  await card.getByText("已可访问（单独授权，共 2 个会话）").waitFor();
  await hand.getByRole("button", { name: "复制加载指令" }).waitFor();
  const prompt = await page.locator(".agent-prompt").innerText();
  assert(prompt.includes(`会话 ID：${made.conversation_id}`) && prompt.includes(`令牌「交接读者 ${STAMP}」`) && prompt.includes("独立的工作区") && prompt.includes("等待我的下一步任务指令"), "handoff prompt");
  assert(!/cvt_|cvd_|\/dl\/|Bearer/.test(prompt), "prompt has no credentials or links");
  const after = (await json("GET", "/api/tokens")).items.find((t) => t.id === reader.id);
  assert(JSON.stringify([after.permissions, after.expires_at, after.name, after.active]) === JSON.stringify([before.permissions, before.expires_at, before.name, before.active]), "token settings unchanged");
  assert(after.conversations.map((c) => c.id).sort().join() === [other.id, made.conversation_id].sort().join(), "exactly one conversation added");
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/handoff2-granted.png` });
  ok("授权给智能体: Recorder token not offered for grant; reader card (name, 读取、导出, expiry, 尚未授权) → confirmation naming id + token → granted; prompt has the id, token name, no credentials; permissions/expiry unchanged, +1 conversation");

  const found = await mcp(reader.token, "search_content", { query: `交接 ${STAMP}` });
  const web = await json("GET", `/api/search?${new URLSearchParams({ q: `交接 ${STAMP}`, conversation_id: made.conversation_id })}`);
  assert(found.items.length === 3 && JSON.stringify(found.items.map((i) => i.web_url)) === JSON.stringify(web.items.map((i) => i.web_url)), `web and MCP agree: ${found.items.map((i) => i.type)}`);
  const msgHit = found.items.find((i) => i.type === "message"), attHit = found.items.find((i) => i.type === "attachment");
  const got = await mcp(reader.token, "get_messages", { conversation_id: made.conversation_id, after_seq: msgHit.message_seq - 1, limit: 1 });
  assert(got.items[0].text.includes("采购合同第三条"), "message retrieved via how_to_open");
  const att = await mcp(reader.token, "get_attachment", { attachment_id: attHit.attachment_id });
  const dlAtt = att.download.url;
  assert(sha(Buffer.from(await (await fetch(dlAtt)).arrayBuffer())) === sha(fileBytes), "attachment bytes verified");
  const exp = await mcp(reader.token, "prepare_conversation_export", { conversation_id: made.conversation_id, wait_seconds: 60 });
  assert(exp.status === "ready", `export ${exp.status}`);
  const zip = Buffer.from(await (await fetch(exp.download.url)).arrayBuffer());
  assert(sha(zip) === exp.download.sha256, "archive sha256");
  const files = unzip(zip);
  const manifest = JSON.parse(files["manifest.json"]);
  const entry = manifest.attachments[0];
  assert(manifest.conversation.id === made.conversation_id && sha(files[entry.path]) === entry.sha256 && entry.sha256 === sha(fileBytes), "workspace verified");
  ok("reader after grant: search_content = web search (3 results), message via get_messages, attachment download and export ZIP verified by SHA-256");

  await page.reload();
  await page.getByRole("button", { name: "导出 / 智能体" }).click();
  await hand.getByLabel("选择令牌").selectOption(reader.id);
  await card.getByRole("button", { name: "取消此会话的授权" }).click();
  await card.getByRole("button", { name: "确认取消授权" }).click();
  await hand.getByText(`已取消令牌「交接读者 ${STAMP}」对此会话的访问`).waitFor();
  assert((await mcp(reader.token, "search_content", { query: `交接 ${STAMP}` })).items.length === 0, "search after removal");
  assert(/not found/.test((await mcp(reader.token, "get_messages", { conversation_id: made.conversation_id })).error), "read after removal");
  assert((await fetch(dlAtt)).status === 401 && (await fetch(exp.download.url)).status === 401, "issued links dead");
  assert((await mcp(reader.token, "get_conversation", { conversation_id: other.id })).id === other.id, "token still valid for its other conversation");
  ok("removed in the UI: subsequent search/read refused, previously issued attachment and export links → 401; the token keeps its other conversation");

  // Web grant endpoints are not available to tokens.
  for (const t of [reader, rec]) {
    const r = await fetch(`${BASE}/api/tokens/${reader.id}/conversations/${made.conversation_id}`, { method: "PUT", headers: { Authorization: `Bearer ${t.token}` } });
    assert(r.status === 403, `token PUT grant → ${r.status}`);
  }
  const anonGrant = await fetch(`${BASE}/api/tokens/${reader.id}/conversations/${made.conversation_id}`, { method: "PUT" });
  assert(anonGrant.status === 401, `anonymous → ${anonGrant.status}`);
  ok("grant endpoint: Recorder/reader bearer tokens 403, anonymous 401");

  console.log(`ALL ${step} CHECKS PASSED`);
} catch (e) {
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/search-failure.png` }).catch(() => {});
  throw e;
} finally {
  for (const id of cleanup.tokens) await call("DELETE", `/api/tokens/${id}`).catch(() => {});
  for (const id of cleanup.convs) await call("DELETE", `/api/conversations/${id}`).catch(() => {});
  console.log(`cleanup: deleted ${cleanup.convs.length} test conversation(s), revoked ${cleanup.tokens.length} test token(s)`);
  await browser.close();
}
