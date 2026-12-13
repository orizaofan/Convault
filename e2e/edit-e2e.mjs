// Editing and deleting messages in the web app (web admin only), end to end:
//   - a Recorder note with an attachment (written over MCP) is corrected inline: cancel keeps the
//     original, a failed save keeps the draft, a concurrent change is shown as a conflict before
//     overwriting; author, attachment and pin stay; "管理员已编辑" is shown
//   - search, MCP reads and a new export follow the correction; an earlier export keeps its text
//   - clearing only the text of a message with a file; deleting whole messages (cancel first):
//     counts drop once, earlier exports and links are revoked, the file is gone everywhere
//   - the reader's position survives an edit and a deletion; Recorder tokens get 403
//   - phone emulation (390×844, touch; Chromium, not a real phone): menu, editor, confirmation
// Synthetic data with a random stamp; deletes its conversation and revokes its token at the end.
//   BASE_URL=... ADMIN_PASSWORD=... [SOFT=1] [SHOTS_DIR=...] node edit-e2e.mjs
import { chromium, devices } from "playwright";
import crypto from "node:crypto";
import zlib from "node:zlib";

const BASE = process.env.BASE_URL ?? "http://127.0.0.1:8080";
const PASSWORD = process.env.ADMIN_PASSWORD;
const SHOTS = process.env.SHOTS_DIR;
const STAMP = "E" + crypto.randomBytes(3).toString("hex").toUpperCase();
const SOFT = process.env.SOFT === "1";
let step = 0;
const ok = (msg) => console.log(`✓ ${++step}. ${msg}`);
const failures = [];
function assert(c, msg) {
  if (c) return;
  if (!SOFT) throw new Error(`ASSERTION FAILED: ${msg}`);
  failures.push(msg);
  console.log(`✗ ${msg}`);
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
  return res.isError ? { error: res.content.map((c) => c.text).join(" ") } : res.structuredContent;
}

// Just enough of a ZIP reader for the export's messages.json and conversation.txt.
function unzip(buf) {
  const out = {};
  const eocd = buf.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  let p = buf.readUInt32LE(eocd + 16);
  for (let i = 0, n = buf.readUInt16LE(eocd + 10); i < n; i++) {
    const method = buf.readUInt16LE(p + 10), csize = buf.readUInt32LE(p + 20);
    const nl = buf.readUInt16LE(p + 28), el = buf.readUInt16LE(p + 30), cl = buf.readUInt16LE(p + 32), lho = buf.readUInt32LE(p + 42);
    const name = buf.toString("utf8", p + 46, p + 46 + nl);
    const start = lho + 30 + buf.readUInt16LE(lho + 26) + buf.readUInt16LE(lho + 28);
    const data = buf.subarray(start, start + csize);
    out[name] = method === 8 ? zlib.inflateRawSync(data) : data;
    p += 46 + nl + el + cl;
  }
  return out;
}

const browser = await chromium.launch();
const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, locale: "zh-CN" });
const page = await context.newPage();
page.on("pageerror", (e) => console.error("page error:", e.message));
const cleanup = { convs: [], tokens: [] };
const csrf = async () => (await context.cookies(BASE)).find((x) => x.name === "__Host-cv_csrf" || x.name === "cv_csrf")?.value ?? "";
const call = async (method, path, data) => page.request.fetch(`${BASE}${path}`, { method, data, headers: { "X-CSRF-Token": await csrf() } });
const json = async (method, path, data) => {
  const r = await call(method, path, data);
  if (!r.ok()) throw new Error(`${method} ${path}: ${r.status()} ${await r.text()}`);
  return r.json();
};
async function allMessages(cid) {
  const items = [];
  for (let after = 0; ; ) {
    const r = await json("GET", `/api/conversations/${cid}/messages?after_seq=${after}&limit=200`);
    items.push(...r.items);
    if (!r.items.length || !r.has_more) return items;
    after = r.items.at(-1).seq;
  }
}
const msgById = async (cid, id) => (await allMessages(cid)).find((m) => m.id === id);
async function exportReady(cid, reuse = true) {
  const e = await json("POST", `/api/conversations/${cid}/exports`, { reuse_existing: reuse });
  for (let i = 0; i < 100; i++) {
    const s = await json("GET", `/api/exports/${e.export_id}`);
    if (s.status === "ready") return s;
    if (["failed", "revoked", "expired"].includes(s.status)) throw new Error(`export ${s.status}`);
    await new Promise((r) => setTimeout(r, 300));
  }
  throw new Error("export not ready");
}
async function archive(exportId) {
  const files = unzip(Buffer.from(await (await call("GET", `/api/exports/${exportId}/archive`)).body()));
  return { messages: JSON.parse(files["messages.json"].toString()).messages, txt: files["conversation.txt"].toString() };
}
const searchMsgs = async (q) => (await json("GET", `/api/search?${new URLSearchParams({ q, types: "message" })}`)).items;
const top = (seq, p = page) => p.evaluate((s) => {
  const st = document.querySelector(".stream"), n = document.getElementById(`msg-${s}`);
  return n ? Math.round(n.getBoundingClientRect().top - st.getBoundingClientRect().top) : null;
}, seq);
const menuOf = (seq, p = page) => p.locator(`#msg-${seq}`).getByRole("button", { name: `消息 #${seq} 的更多操作` });
async function openMessageMenu(seq) {
  await page.locator(`#msg-${seq}`).hover();
  await menuOf(seq).click();
}
async function showMessage(seq) {
  while (!(await page.locator(`#msg-${seq}`).count())) {
    // Scrolling the load button into view already starts the next page.
    const first = await page.locator(".stream .msg").first().getAttribute("id");
    await page.locator(".stream").evaluate(el => { el.scrollTop = 0; });
    await page.waitForFunction(id => document.querySelector(".stream .msg")?.id !== id, first);
  }
}
async function placeAt(seq, offset) {
  await page.locator(".stream").evaluate((st, [s, o]) => {
    const n = document.getElementById(`msg-${s}`);
    st.scrollTop += n.getBoundingClientRect().top - st.getBoundingClientRect().top - o;
  }, [seq, offset]);
  await page.waitForTimeout(300);
}

try {
  await page.goto(BASE);
  await page.locator('input[autocomplete="username"]').fill(process.env.ADMIN_USERNAME ?? "admin");
  await page.getByLabel("密码").fill(PASSWORD);
  await page.getByRole("button", { name: "登录" }).click();
  await page.locator(".sidebar").waitFor();

  // ------------------------------------------------------------ fixtures
  await page.goto(`${BASE}/#/settings/tokens`);
  await page.locator(".settings-page-head").getByRole("button", { name: "创建令牌" }).click(); // the form is its own view
  const form = page.locator(".token-form");
  await form.getByPlaceholder("如 Codex 笔记本").fill(`编辑测试 ${STAMP}`);
  await form.getByRole("button", { name: "记录员（Recorder）" }).click();
  await form.getByRole("button", { name: "创建令牌" }).click();
  await page.locator(".notice", { hasText: `编辑测试 ${STAMP}` }).waitFor();
  await page.locator(".bot-connect summary").click();
  const REC = (await page.locator(".notice .copy-box").innerText()).trim();
  cleanup.tokens.push(await page.locator("[data-token-id]", { hasText: `编辑测试 ${STAMP}` }).getAttribute("data-token-id"));
  const R = await mcp(REC, "create_conversation", { title: `编辑删除 ${STAMP}`, idempotency_key: key() });
  assert(!R.error, `create_conversation: ${R.error}`);
  cleanup.convs.push(R.conversation_id);
  const cid = R.conversation_id;
  const file = Buffer.concat([Buffer.from(`%PDF-1.4\n% 会议附件 ${STAMP}\n`), crypto.randomBytes(30 * 1024)]);
  const begin = await mcp(REC, "begin_attachment_upload", { conversation_id: cid, filename: `会议附件 ${STAMP}.pdf`, size_bytes: file.length, sha256: sha(file), mime_type: "application/pdf", idempotency_key: key() });
  const put = await fetch(begin.upload.chunk_url.replace("{offset}", "0"), { method: "PUT", body: file, headers: { Authorization: `Bearer ${REC}`, "X-Chunk-SHA256": sha(file) } });
  assert(put.status === 200, `chunk PUT ${put.status}`);
  assert((await mcp(REC, "complete_attachment_upload", { upload_id: begin.upload_id })).status === "ready", "upload complete");
  const NOTE_KEY = key();
  const ORIGINAL = `原始记录 ${STAMP}：报价 120 万，周三签约`;
  const noteArgs = { conversation_id: cid, text: ORIGINAL, author_label: "Grok", attachment_upload_ids: [begin.upload_id], idempotency_key: NOTE_KEY };
  const note = await mcp(REC, "append_message", noteArgs);
  assert(note.saved && note.attachments.length === 1, `note: ${JSON.stringify(note)}`);
  const attId = note.attachments[0].attachment_id;
  for (let i = 2; i <= 50; i++) await json("POST", `/api/conversations/${cid}/messages`, { text: `段落 ${String(i).padStart(2, "0")} ${STAMP}` + (i % 6 === 0 ? "\n" + "较长的一段内容。".repeat(12) : "") });
  const up = await page.request.post(`${BASE}/api/conversations/${cid}/uploads?filename=${encodeURIComponent(`附图 ${STAMP}.pdf`)}`, { data: Buffer.from(`%PDF-1.4 ${STAMP}`), headers: { "X-CSRF-Token": await csrf(), "Content-Type": "application/pdf" } });
  const W = await json("POST", `/api/conversations/${cid}/messages`, { text: `附言 ${STAMP}：只想去掉这句话`, attachment_ids: [(await up.json()).id] });
  await json("PUT", `/api/messages/${note.message_id}/pin`, { pinned: true });
  const E1 = await exportReady(cid);
  const count0 = (await json("GET", `/api/conversations/${cid}`)).message_count;
  ok(`fixtures (stamp ${STAMP}): Recorder created the conversation and note #1 with a PDF over MCP (pinned); 49 web messages; #${W.seq} with text and a file; export E1 ready; ${count0} messages`);

  await page.goto(`${BASE}/#/c/${cid}`);
  await page.reload();
  await page.locator(`#msg-${W.seq}`).waitFor();
  await showMessage(1);
  await page.locator("#msg-1").scrollIntoViewIfNeeded();

  // ------------------------------------------------------------ 1. menu by keyboard, cancel
  await menuOf(1).focus();
  await page.keyboard.press("Enter");
  await page.getByRole("menu").waitFor();
  assert((await page.evaluate(() => document.activeElement?.textContent)) === "编辑文字", "first menu item focused");
  await shot(page, "e1-menu");
  await page.keyboard.press("ArrowDown");
  assert((await page.evaluate(() => document.activeElement?.textContent)) === "复制文字", "ArrowDown moves to 复制文字");
  const labels = await page.getByRole("menuitem").allInnerTexts();
  const pinIndex = labels.findIndex((label) => label.includes("置顶"));
  assert(pinIndex > 1, "pin is available after copy");
  for (let i = 1; i < pinIndex; i++) await page.keyboard.press("ArrowDown");
  assert(/置顶/.test(await page.evaluate(() => document.activeElement?.textContent)), "ArrowDown moves to 置顶");
  await page.keyboard.press("End");
  assert((await page.evaluate(() => document.activeElement?.textContent)) === "删除整条消息", "End moves to 删除整条消息 (last, after a divider)");
  await page.keyboard.press("Home");
  await page.keyboard.press("Enter");
  const box = page.getByLabel("编辑消息 #1 的文字");
  await box.waitFor();
  assert(await box.evaluate((el) => el === document.activeElement), "editor focused");
  assert((await box.inputValue()) === ORIGINAL, "editor starts from the current text");
  await box.press("End");
  await page.keyboard.type(" 这句不会保存");
  await page.locator("#msg-1").getByRole("button", { name: "取消", exact: true }).click();
  await page.locator("#msg-1 .msg-text", { hasText: ORIGINAL }).waitFor();
  assert(await menuOf(1).evaluate((el) => el === document.activeElement), "focus back on the menu button");
  assert((await msgById(cid, note.message_id)).text === ORIGINAL, "cancel saved nothing");
  ok("⋯ menu by keyboard (Enter, ↓/↑), 编辑文字, typed, 取消: text unchanged on the server, focus back on ⋯");

  // ------------------------------------------------------------ 2. failed save keeps the draft
  const CORRECTED = `更正记录 ${STAMP}：报价 102 万，周四签约`;
  let failNext = true;
  await page.route(`**/api/messages/${note.message_id}`, async (route) => {
    if (route.request().method() === "PATCH" && failNext) {
      failNext = false;
      return route.fulfill({ status: 503, contentType: "application/json", body: JSON.stringify({ detail: "服务暂时不可用（测试注入）" }) });
    }
    return route.continue();
  });
  await openMessageMenu(1);
  await page.getByRole("menuitem", { name: "编辑文字" }).click();
  await box.fill(CORRECTED);
  await page.locator("#msg-1").getByRole("button", { name: "保存", exact: true }).click();
  await page.locator("#msg-1 .error-text", { hasText: "你的修改仍在编辑框中" }).waitFor();
  assert((await box.inputValue()) === CORRECTED, "draft kept after the failed save");
  assert((await msgById(cid, note.message_id)).text === ORIGINAL, "failed save changed nothing");
  await shot(page, "e2-failed-save-draft-kept");
  await page.locator("#msg-1").getByRole("button", { name: "保存", exact: true }).click();
  await page.locator("#msg-1 .msg-text", { hasText: CORRECTED }).waitFor();
  await page.unroute(`**/api/messages/${note.message_id}`);
  const edited = await msgById(cid, note.message_id);
  assert(edited.text === CORRECTED && edited.edited_at && edited.text_revision === 1, `edited ${JSON.stringify(edited.text_revision)}`);
  assert(edited.source.kind === "agent" && edited.pinned && edited.attachments.map((a) => a.id).join() === attId && edited.seq === 1, "author, pin, attachment, seq kept");
  const tag = page.locator("#msg-1 .edited-tag");
  assert((await tag.innerText()).includes("管理员已编辑") && (await tag.getAttribute("title")).includes("不是原作者的原话"), "管理员已编辑 shown");
  assert((await page.locator("#msg-1 .msg-sender .sender-name").innerText()).includes(`编辑测试 ${STAMP}`), "still shown as the Recorder's note");
  await page.locator("#msg-1 .file-card", { hasText: `会议附件 ${STAMP}.pdf` }).waitFor();
  assert((await json("GET", `/api/conversations/${cid}`)).message_count === count0, "count unchanged by an edit");
  await shot(page, "e3-edited-note");
  ok(`save failed once (503 injected): error shown, draft kept, server unchanged; retry saved: same id/seq, author still the Recorder token, PDF and pin kept, “管理员已编辑”, count ${count0}`);

  // ------------------------------------------------------------ 3. concurrent change → conflict
  await openMessageMenu(1);
  await page.getByRole("menuitem", { name: "编辑文字" }).click();
  await json("PATCH", `/api/messages/${note.message_id}`, { text: `另一处的修改 ${STAMP}`, base_revision: 1 }); // e.g. another tab
  const MINE = `${CORRECTED}（已核对）`;
  await box.fill(MINE);
  await page.locator("#msg-1").getByRole("button", { name: "保存", exact: true }).click();
  const conflict = page.locator("#msg-1 .edit-conflict");
  await conflict.waitFor();
  assert((await conflict.innerText()).includes(`另一处的修改 ${STAMP}`), "conflict shows the other change");
  assert((await msgById(cid, note.message_id)).text === `另一处的修改 ${STAMP}`, "nothing overwritten before the user decides");
  assert((await box.inputValue()) === MINE, "my draft still in the editor");
  await shot(page, "e4-conflict");
  await conflict.getByRole("button", { name: "用我的版本覆盖" }).click();
  await page.locator("#msg-1 .msg-text", { hasText: MINE }).waitFor();
  const afterConflict = await msgById(cid, note.message_id);
  assert(afterConflict.text === MINE && afterConflict.text_revision === 3, `after override: rev ${afterConflict.text_revision}`);
  ok("changed elsewhere while editing (revision 1→2): save answered with the conflict and the other text, nothing overwritten; 用我的版本覆盖 saved (revision 3)");

  // ------------------------------------------------------------ 4. search, MCP, exports follow
  assert((await searchMsgs(`120 万 ${STAMP}`)).length === 0, "old wording no longer found");
  const hit = await searchMsgs(`102 万 ${STAMP}`);
  assert(hit.length === 1 && hit[0].message_id === note.message_id, "corrected wording found");
  const viaMcp = await mcp(REC, "get_messages", { conversation_id: cid, limit: 1 });
  assert(viaMcp.items[0].text === MINE && viaMcp.items[0].edited_at && viaMcp.items[0].source.kind === "agent", "MCP get_messages");
  assert((await mcp(REC, "search_content", { query: `120 万 ${STAMP}` })).items.length === 0, "MCP search: old wording gone");
  await page.goto(`${BASE}/#/search?${new URLSearchParams({ q: `102 万 ${STAMP}` })}`);
  await page.locator(".result-list > li").first().waitFor();
  const excerpt = await page.locator(".result-list > li").first().innerText();
  assert(excerpt.includes("102 万") && !excerpt.includes("120 万"), `search page excerpt: ${excerpt}`);
  const E2 = await exportReady(cid);
  assert(E2.export_id !== E1.export_id, "new export, not the earlier one reused");
  const a1 = await archive(E1.export_id), a2 = await archive(E2.export_id);
  const n1 = a1.messages.find((m) => m.id === note.message_id), n2 = a2.messages.find((m) => m.id === note.message_id);
  assert(n1.text === ORIGINAL && !n1.edited_at && !a1.txt.includes("管理员已编辑"), "E1 keeps the captured original");
  assert(n2.text === MINE && n2.edited_at && n2.source.kind === "agent" && n2.attachments.length === 1 && a2.txt.includes("管理员已编辑"), "E2 has the correction, marked");
  assert((await json("GET", `/api/exports/${E1.export_id}`)).status === "ready", "an edit revokes no export");
  ok(`search (web page and API) and MCP (get_messages, search_content) find the correction, not “120 万”; new export E2 has it marked 管理员已编辑 with the PDF; earlier E1 still ready with the original wording`);

  // ------------------------------------------------------------ 5. clear only the text
  await page.goto(`${BASE}/#/c/${cid}`);
  await page.locator(`#msg-${W.seq}`).waitFor();
  await openMessageMenu(W.seq);
  await page.getByRole("menuitem", { name: "编辑文字" }).click();
  await page.getByLabel(`编辑消息 #${W.seq} 的文字`).fill("");
  await page.locator(`#msg-${W.seq}`).getByText("保存后这条消息只保留 1 个附件").waitFor();
  await page.locator(`#msg-${W.seq}`).getByRole("button", { name: "保存", exact: true }).click();
  await page.locator(`#msg-${W.seq} .edited-tag`).waitFor();
  assert(!(await page.locator(`#msg-${W.seq} .msg-text`).count()) && (await page.locator(`#msg-${W.seq} .file-card`).count()) === 1, "text gone, file kept");
  const w2 = await msgById(cid, W.id);
  assert(w2.text === "" && w2.attachments.length === 1, "server: text cleared, file kept");
  ok(`#${W.seq}: text cleared in the editor (hint: only the file stays), file kept`);

  // ------------------------------------------------------------ 6. reader position, delete cancel/confirm
  await showMessage(30);
  await placeAt(30, 50);
  const before30 = await top(30);
  await openMessageMenu(31);
  await page.getByRole("menuitem", { name: "删除整条消息" }).click();
  const confirm31 = page.getByRole("alertdialog", { name: "删除整条消息 #31" });
  await confirm31.waitFor();
  assert((await confirm31.innerText()).includes(`段落 31 ${STAMP}`) && (await confirm31.innerText()).includes("这条消息没有附件"), "excerpt and no attachments");
  assert(await confirm31.getByRole("button", { name: "取消", exact: true }).evaluate((el) => el === document.activeElement), "取消 focused");
  await page.keyboard.press("Escape");
  await confirm31.waitFor({ state: "detached" });
  assert((await allMessages(cid)).some((m) => m.seq === 31), "cancel (Escape) kept #31");
  await openMessageMenu(31);
  await page.getByRole("menuitem", { name: "删除整条消息" }).click();
  await confirm31.getByRole("button", { name: "确认删除" }).click();
  await page.locator("#msg-31").waitFor({ state: "detached" });
  await page.waitForTimeout(300);
  const after30 = await top(30);
  assert(Math.abs(after30 - before30) <= 2, `#30 stayed (${before30} → ${after30})`);
  await openMessageMenu(30);
  await page.getByRole("menuitem", { name: "编辑文字" }).click();
  await page.getByLabel("编辑消息 #30 的文字").fill(`段落 30 ${STAMP}（补充）\n第二行\n第三行\n第四行`);
  await page.locator("#msg-30").getByRole("button", { name: "保存", exact: true }).click();
  await page.locator("#msg-30 .edited-tag").waitFor();
  await page.waitForTimeout(300);
  const edited30 = await top(30);
  assert(Math.abs(edited30 - before30) <= 2, `#30 stayed after its edit (${before30} → ${edited30})`);
  const count1 = (await json("GET", `/api/conversations/${cid}`)).message_count;
  assert(count1 === count0 - 1, `count ${count0} → ${count1}`);
  for (const e of [E1, E2]) assert((await json("GET", `/api/exports/${e.export_id}`)).status === "revoked", `${e.export_id} (contains #31) revoked`);
  ok(`reading #30 at ${before30}px: deleted #31 below it (Escape cancelled first; confirmation showed the excerpt and “没有附件”) → #30 at ${after30}px; edited #30 to 4 lines → ${edited30}px; count ${count0} → ${count1}; E1 and E2 (both contain #31) revoked`);

  // ------------------------------------------------------------ 7. delete the Recorder note
  const E4 = await exportReady(cid); // taken now: contains the corrected note
  const e2link = E4.download.url;
  const attLink = (await json("POST", `/api/attachments/${attId}/download-url`)).url;
  assert((await fetch(e2link)).status === 200 && (await fetch(attLink)).status === 200, "links work before");
  await showMessage(1);
  await page.locator("#msg-1").scrollIntoViewIfNeeded();
  await openMessageMenu(1);
  await page.getByRole("menuitem", { name: "删除整条消息" }).click();
  const confirm1 = page.getByRole("alertdialog", { name: "删除整条消息 #1" });
  const ctext = await confirm1.innerText();
  assert(ctext.includes("更正记录") && ctext.includes("将同时删除 1 个附件") && ctext.includes("编辑文字"), `confirmation: ${ctext}`);
  await shot(page, "e5-delete-confirmation");
  await confirm1.getByRole("button", { name: "取消", exact: true }).click();
  assert((await msgById(cid, note.message_id)) && (await fetch(attLink)).status === 200, "cancel kept the note and its file");
  await openMessageMenu(1);
  await page.getByRole("menuitem", { name: "删除整条消息" }).click();
  await confirm1.getByRole("button", { name: "确认删除" }).click();
  await page.locator("#msg-1").waitFor({ state: "detached" });
  const count2 = (await json("GET", `/api/conversations/${cid}`)).message_count;
  await page.locator(".title-wrap .header-counts", { hasText: `${count2} 条消息` }).waitFor();
  await page.locator(`.conv-item[href="#/c/${cid}"][title^="${count2} 条消息"]`).waitFor();
  assert(count2 === count1 - 1, `count ${count1} → ${count2}`);
  assert((await call("DELETE", `/api/messages/${note.message_id}`)).status() === 404, "second delete: 404");
  assert((await json("GET", `/api/conversations/${cid}`)).message_count === count2, "count dropped once");
  assert((await json("GET", `/api/exports/${E4.export_id}`)).status === "revoked", "E4 (contains the note) revoked");
  assert((await fetch(e2link)).status === 401 && (await fetch(attLink)).status === 401, "export and file links revoked");
  assert((await call("GET", `/api/attachments/${attId}`)).status() === 404, "attachment gone");
  assert((await json("GET", `/api/conversations/${cid}/pins`)).items.length === 0, "pin gone");
  assert(!(await json("GET", `/api/conversations/${cid}/files?limit=100`)).items.some((f) => f.id === attId), "file drawer");
  assert((await searchMsgs(`102 万 ${STAMP}`)).length === 0, "search");
  assert(!(await mcp(REC, "get_messages", { conversation_id: cid, limit: 5 })).items.some((m) => m.id === note.message_id), "MCP");
  const E3 = await exportReady(cid);
  assert(!(await archive(E3.export_id)).messages.some((m) => m.id === note.message_id), "new export without it");
  await shot(page, "e6-after-delete");
  ok(`deleted the Recorder note (cancel first kept it): count ${count1} → ${count2} in header, sidebar and API, once (repeat 404); export E4 taken just before (with the note) revoked, its link and the PDF link 401; gone from pins, files, search, MCP and a new export`);

  // ------------------------------------------------------------ 8. tokens stay append-only
  const anyMsg = (await allMessages(cid))[0];
  const h = { Authorization: `Bearer ${REC}`, "Content-Type": "application/json" };
  const pt = await fetch(`${BASE}/api/messages/${anyMsg.id}`, { method: "PATCH", headers: h, body: JSON.stringify({ text: "x", base_revision: 0 }) });
  const dt = await fetch(`${BASE}/api/messages/${anyMsg.id}`, { method: "DELETE", headers: h });
  assert(pt.status === 403 && dt.status === 403, `token: PATCH ${pt.status}, DELETE ${dt.status}`);
  const replay = await mcp(REC, "append_message", noteArgs);
  assert(/deleted by the user/.test(replay.error ?? ""), `retry of the deleted note: ${JSON.stringify(replay)}`);
  assert((await json("GET", `/api/conversations/${cid}`)).message_count === count2, "retry recreated nothing");
  ok("Recorder token: PATCH and DELETE /api/messages → 403; retrying the deleted note's append (same key) is refused, not re-created");

  // ------------------------------------------------------------ 9. phone (emulated)
  const phone = await browser.newContext({ ...devices["iPhone 13"], locale: "zh-CN", storageState: await context.storageState() });
  const pp = await phone.newPage();
  await pp.goto(`${BASE}/#/c/${cid}`);
  await pp.locator(`#msg-${W.seq}`).waitFor();
  const btn = menuOf(48, pp);
  const tapMenu = async () => {
    const message = pp.locator("#msg-48");
    if (!(await pp.locator("#msg-48.actions-open").count())) await message.locator(".bubble").first().tap();
    await pp.locator("#msg-48.actions-open").waitFor();
    await btn.tap();
  };
  await tapMenu();
  const item = pp.getByRole("menuitem", { name: "编辑文字" });
  const ib = await item.boundingBox();
  assert(ib.height >= 40 && ib.x >= 0 && ib.x + ib.width <= 390, `menu item ${JSON.stringify(ib)}`);
  await shot(pp, "e7-phone-menu");
  await item.tap();
  const pbox = pp.getByLabel("编辑消息 #48 的文字");
  const bb = await pbox.boundingBox();
  assert(bb.x >= 0 && bb.x + bb.width <= 390, `editor fits ${JSON.stringify(bb)}`);
  await pp.locator("#msg-48").getByRole("button", { name: "取消", exact: true }).tap();
  await tapMenu();
  await pp.getByRole("menuitem", { name: "删除整条消息" }).tap();
  const pc = pp.getByRole("alertdialog", { name: "删除整条消息 #48" });
  const cb = await pc.boundingBox();
  assert(cb.x >= 0 && cb.x + cb.width <= 390, `confirmation fits ${JSON.stringify(cb)}`);
  await shot(pp, "e8-phone-confirmation");
  await pc.getByRole("button", { name: "取消", exact: true }).tap();
  assert((await allMessages(cid)).some((m) => m.seq === 48), "phone cancel kept #48");
  await phone.close();
  ok(`phone emulation (iPhone 13 profile, touch): ⋯ visible, menu items ${Math.round(ib.height)}px tall, editor ${Math.round(bb.width)}px and confirmation ${Math.round(cb.width)}px wide within 390px; both cancelled`);
} catch (e) {
  console.error(e);
  failures.push(String(e.message ?? e));
} finally {
  for (const id of cleanup.tokens) await call("DELETE", `/api/tokens/${id}`).catch(() => {});
  for (const id of cleanup.convs) await call("DELETE", `/api/conversations/${id}`).catch(() => {});
  console.log(`cleanup: deleted ${cleanup.convs.length} test conversation(s), revoked ${cleanup.tokens.length} test token(s)`);
  await browser.close();
}
if (failures.length) {
  console.log(`\n${failures.length} check(s) failed:\n- ${failures.join("\n- ")}`);
  process.exit(1);
}
console.log(`\nall ${step} checks passed`);
