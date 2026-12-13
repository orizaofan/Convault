// Interaction quality of search and 授权给智能体: whole user journeys rather than single features.
//   1. draft + upload in A → search → result in B → Back → Back: draft, upload target, query, filters, scroll
//   2. grant to a temporary read/export token, clipboard failure after the grant, retry the copy only
//   3. keyboard (Tab/Enter/Escape, focus restoration), rapid typing, slow responses, composition via
//      Chromium's IME input path (CDP Input.imeSetComposition; emulated, not a real IME)
//   4. phone-sized viewports (emulated Chromium, not a real iPhone or its keyboard): long Chinese
//      filenames, results, dialogs, short viewport height
// Synthetic data with a random stamp; deletes its conversations and revokes its token at the end.
// Run it against an isolated deployment: it slows down and fails requests in its own browser only.
//   BASE_URL=... ADMIN_PASSWORD=... [SHOTS_DIR=...] [VIDEO_DIR=...] node interaction-e2e.mjs
import { chromium } from "playwright";
import crypto from "node:crypto";

const BASE = process.env.BASE_URL ?? "http://127.0.0.1:8080";
const PASSWORD = process.env.ADMIN_PASSWORD;
const SHOTS = process.env.SHOTS_DIR;
const VIDEO = process.env.VIDEO_DIR;
const STAMP = "T" + crypto.randomBytes(3).toString("hex").toUpperCase();
let step = 0;
const ok = (msg) => console.log(`✓ ${++step}. ${msg}`);
// SOFT=1 (for finding defects): report every failed check and continue where the journey allows.
const SOFT = process.env.SOFT === "1";
const failures = [];
function assert(c, msg) {
  if (c) return;
  if (!SOFT) throw new Error(`ASSERTION FAILED: ${msg}`);
  failures.push(msg);
  console.log(`✗ ${msg}`);
}
const shot = async (p, name) => SHOTS && p.screenshot({ path: `${SHOTS}/${name}.png` });

const browser = await chromium.launch();
const context = await browser.newContext({
  viewport: { width: 1280, height: 800 },
  locale: "zh-CN",
  ...(VIDEO ? { recordVideo: { dir: VIDEO, size: { width: 1280, height: 800 } } } : {}),
});
const page = await context.newPage();
page.on("pageerror", (e) => console.error("page error:", e.message));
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
const results = (p = page) => p.locator(".result-list > li");
const isSearch = (url) => new URL(url).pathname === "/api/search";
const focused = (p = page) => p.evaluate(() => {
  const a = document.activeElement;
  return a ? `${a.tagName.toLowerCase()}|${a.getAttribute("aria-label") ?? ""}|${a.getAttribute("href") ?? ""}|${(a.textContent ?? "").trim().slice(0, 30)}` : "";
});
const overflowX = (p) => p.evaluate(() => {
  const vw = document.documentElement.clientWidth;
  const wide = [...document.querySelectorAll("body *")].filter((el) => {
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.right > vw + 1 && getComputedStyle(el).position !== "fixed";
  }).map((el) => `${el.tagName.toLowerCase()}.${[...el.classList].join(".")}`);
  return { page: document.documentElement.scrollWidth - vw, wide: wide.slice(0, 5) };
});

const LONG_NAME = `二〇二六年第三季度华东区域供应链采购合同补充协议（最终修订版·法务审核意见已合并）_Contract_Final_Revision_EastChina_${STAMP}.pdf`;

try {
  await page.goto(BASE);
  await page.locator('input[autocomplete="username"]').fill(process.env.ADMIN_USERNAME ?? "admin");
  await page.getByLabel("密码").fill(PASSWORD);
  await page.getByRole("button", { name: "登录" }).click();
  await page.locator(".sidebar").waitFor();
  const cfg = await json("GET", "/api/config");

  // ------------------------------------------------------------ fixtures
  const A = await newConv(`交互演示 A ${STAMP}`);
  for (let i = 0; i < 45; i++) await sendMsg(A.id, `A 的历史消息 ${i} ${STAMP}`);
  const B = await newConv(`交互演示 B ${STAMP}`);
  const target = await sendMsg(B.id, `条目 000 ${STAMP} 这是要打开的较早消息`);
  for (let i = 1; i < 45; i++) await sendMsg(B.id, `条目 ${String(i).padStart(3, "0")} ${STAMP} 填充`);
  const longAtt = await uploadFile(B.id, LONG_NAME, Buffer.from(`%PDF-1.4 ${STAMP}`));
  const withLong = await sendMsg(B.id, `长文件名 ${STAMP}`, [longAtt.id]);
  ok(`fixtures (stamp ${STAMP}): A with 45 messages, B with 46 incl. 45 “条目 …” and one attachment with a ${[...LONG_NAME].length}-character Chinese name`);

  // ------------------------------------------------------------ journey 1
  // Slow the chunk uploads (this browser only) so the upload is still running while we navigate.
  let chunkPuts = [];
  await page.route("**/api/upload-sessions/*/chunks/*", async (route) => {
    chunkPuts.push(route.request().url());
    await new Promise((r) => setTimeout(r, 1500));
    await route.continue();
  });
  await page.goto(`${BASE}/#/c/${A.id}`);
  await page.locator(".msg").first().waitFor();
  const DRAFT = `草稿：还没写完的说明 ${STAMP}\n第二行`;
  await page.locator(".composer textarea").fill(DRAFT);
  const big = Buffer.alloc(cfg.upload_chunk_bytes * 3 + 12345, 7);
  await page.locator('.composer input[type="file"]').setInputFiles({ name: `上传中-${STAMP}.bin`, mimeType: "application/octet-stream", buffer: big });
  await page.locator(".pending.uploading").waitFor();
  await shot(page, "j1-1-draft-and-upload-in-A");
  ok("A: draft typed, 3-chunk upload started (chunks slowed to 1.5 s each in this browser)");

  await page.locator(".header-actions").getByRole("link", { name: "搜索" }).click();
  await page.getByLabel("搜索关键词").waitFor();
  assert((await page.getByLabel("搜索范围").inputValue()) === A.id, "scope A preselected");
  await page.getByLabel("搜索范围").selectOption("");
  await page.getByRole("button", { name: "消息", exact: true }).click();
  await page.getByLabel("包含已归档会话").check();
  const today = new Date();
  const ymd = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, "0")}-${String(today.getDate()).padStart(2, "0")}`;
  await page.getByLabel("开始日期").fill(ymd);
  const q1 = `条目 ${STAMP}`;
  const r1 = page.waitForResponse((r) => isSearch(r.url()) && new URL(r.url()).searchParams.get("q") === q1);
  await page.getByLabel("搜索关键词").fill(q1);
  await r1;
  await results().nth(19).waitFor();
  await page.getByRole("button", { name: "加载更多结果" }).click();
  await page.waitForFunction(() => document.querySelectorAll(".result-list > li").length === 40);
  const targetHref = `#/c/${B.id}/m/${target.seq + 34}`; // 条目 034, deep in the list
  const link = page.locator(`.result-list a[href="${targetHref}"]`);
  await link.scrollIntoViewIfNeeded();
  const scrollBefore = await page.locator(".search-results").evaluate((el) => el.scrollTop);
  const hashBefore = await page.evaluate(() => location.hash);
  assert(scrollBefore > 200, `list scrolled (${scrollBefore})`);
  await shot(page, "j1-2-search-results-scrolled");
  await link.click();
  await page.locator(`#msg-${target.seq + 34}.highlight`).waitFor({ timeout: 15000 });
  await shot(page, "j1-3-source-message-in-B");
  assert((await page.locator(".pending").count()) === 0, "B shows no pending upload from A");
  assert((await page.locator(".composer textarea").inputValue()) === "", "B's composer is empty");
  ok(`search: 全部会话 + 消息 + 包含已归档 + 从 ${ymd}, 40 results loaded, scrolled to ${scrollBefore}px, opened 条目 034 in B (highlighted); B has no draft or upload of A`);

  await page.goBack();
  await page.waitForFunction(() => document.querySelectorAll(".result-list > li").length === 40);
  await page.waitForTimeout(300);
  const back = {
    hash: await page.evaluate(() => location.hash),
    q: await page.getByLabel("搜索关键词").inputValue(),
    scope: await page.getByLabel("搜索范围").inputValue(),
    msgChip: await page.getByRole("button", { name: "消息", exact: true }).getAttribute("aria-pressed"),
    arch: await page.getByLabel("包含已归档会话").isChecked(),
    from: await page.getByLabel("开始日期").inputValue(),
    scroll: await page.locator(".search-results").evaluate((el) => el.scrollTop),
    focus: await focused(),
  };
  assert(back.hash === hashBefore && back.q === q1 && back.scope === "" && back.msgChip === "true" && back.arch && back.from === ymd, `state restored: ${JSON.stringify(back)}`);
  assert(Math.abs(back.scroll - scrollBefore) <= 2, `scroll restored: ${back.scroll} vs ${scrollBefore}`);
  assert(back.focus.includes(targetHref), `focus returns to the opened result, not the search box: ${back.focus}`);
  await shot(page, "j1-4-back-to-results");
  ok(`Back: same URL, query, scope, type, archived and date filters, 40 results, scroll ${back.scroll}px (was ${scrollBefore}), focus on the opened result`);

  await page.goBack();
  await page.locator(".conv-header h2", { hasText: `交互演示 A ${STAMP}` }).waitFor();
  assert((await page.locator(".composer textarea").inputValue()) === DRAFT, `draft kept in A: ${JSON.stringify(await page.locator(".composer textarea").inputValue())}`);
  if (SOFT && (await page.locator(".composer textarea").inputValue()) !== DRAFT) await page.locator(".composer textarea").fill(DRAFT);
  await page.locator(".pending", { hasText: `上传中-${STAMP}.bin` }).waitFor();
  await page.locator(".msg", { hasText: `A 的历史消息 44 ${STAMP}` }).waitFor();
  await page.waitForTimeout(300);
  const atBottom = await page.locator(".stream").evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight < 4);
  await shot(page, "j1-5-back-in-A-draft-and-upload");
  await page.locator(".pending.done", { hasText: `上传中-${STAMP}.bin` }).waitFor({ timeout: 60000 });
  await page.unroute("**/api/upload-sessions/*/chunks/*");
  assert(atBottom, "A reopens at its latest messages");
  const sessions = new Set(chunkPuts.map((u) => new URL(u).pathname.split("/")[3]));
  // The optimistic message can appear before the server commits its attachments.
  const acceptedMessage = page.waitForResponse(r => r.request().method() === "POST"
    && new URL(r.url()).pathname === `/api/conversations/${A.id}/messages`);
  await page.getByRole("button", { name: "发送" }).click();
  assert((await acceptedMessage).ok(), "server accepted the draft and its file");
  await page.locator(".msg", { hasText: `草稿：还没写完的说明 ${STAMP}` }).waitFor();
  const inA = (await json("GET", `/api/conversations/${A.id}/files?limit=100`)).items.filter((a) => a.original_name === `上传中-${STAMP}.bin`);
  const inB = (await json("GET", `/api/conversations/${B.id}/files?limit=100`)).items.filter((a) => a.original_name === `上传中-${STAMP}.bin`);
  assert(inA.length === 1 && inA[0].size_bytes === big.length && inB.length === 0, `upload landed in A only (A ${inA.length}, B ${inB.length})`);
  ok(`Back again: A's draft (2 lines) intact, upload still listed and finished (${chunkPuts.length} chunk PUTs, ${sessions.size} session) into A only; stream at latest messages: ${atBottom}; sent draft + file together`);

  // ------------------------------------------------------------ journey 2
  const C = await newConv(`交互读者原有会话 ${STAMP}`);
  const reader = await json("POST", "/api/tokens", { name: `交互读者 ${STAMP}`, conversation_ids: [C.id], expires_in_days: 1, permissions: ["read", "export"] });
  cleanup.tokens.push(reader.id);
  let grants = 0;
  page.on("request", (r) => r.method() === "PUT" && /\/api\/tokens\/[^/]+\/conversations\/[^/]+$/.test(new URL(r.url()).pathname) && grants++);
  await page.evaluate(() => {
    // The browser refuses clipboard writes (as with a denied permission or an insecure context).
    window.__clip = { fail: true, text: null };
    navigator.clipboard.writeText = async (t) => {
      if (window.__clip.fail) throw new DOMException("Write permission denied.", "NotAllowedError");
      window.__clip.text = t;
    };
  });
  await page.getByRole("button", { name: "导出 / 智能体" }).click();
  const hand = page.locator("section.handoff");
  await hand.getByLabel("选择令牌").selectOption(reader.id);
  const card = hand.locator(".token-card");
  await card.getByText("尚未授权").waitFor();
  // Keyboard: open the confirmation, Escape closes it and focus goes back to the button.
  await card.getByRole("button", { name: "授权给智能体" }).focus();
  await page.keyboard.press("Enter");
  await card.locator(".confirm-box").waitFor();
  const inConfirm = await focused();
  await page.keyboard.press("Escape");
  const escClosed = await card.locator(".confirm-box").waitFor({ state: "detached", timeout: 2000 }).then(() => true, () => false);
  const afterEsc = await focused();
  assert(escClosed, "Escape closes the confirmation");
  if (!escClosed) await card.getByRole("button", { name: "取消" }).click();
  assert(inConfirm.includes("确认授权") || inConfirm.includes("取消") || inConfirm.startsWith("div|确认授权"), `focus moves into the confirmation: ${inConfirm}`);
  assert(afterEsc.includes("授权给智能体"), `Escape returns focus to 授权给智能体: ${afterEsc}`);
  ok(`keyboard: Enter opens the confirmation (focus → ${inConfirm.split("|").filter(Boolean).pop()}), Escape closes it, focus back on 授权给智能体`);

  await card.getByRole("button", { name: "授权给智能体" }).click();
  await card.getByRole("button", { name: "确认授权" }).click();
  await hand.getByText(`已授权令牌「交互读者 ${STAMP}」访问此会话`).waitFor();
  await hand.getByRole("button", { name: "复制加载指令" }).click();
  await page.waitForTimeout(3000); // longer than the old 2.5 s message timeout
  const failText = await hand.innerText();
  await shot(page, "j2-1-granted-copy-failed");
  assert(/已授权/.test(failText) && /复制失败/.test(failText), `says granted + copy failed: ${failText}`);
  assert(grants === 1, `one grant request (${grants})`);
  const tok = (await json("GET", "/api/tokens")).items.find((t) => t.id === reader.id);
  assert(tok.conversations.some((c) => c.id === A.id), "grant persisted");
  ok("clipboard refused after a successful grant: panel says access granted and copy failed (still shown after 3 s), grant stored once");

  await page.evaluate(() => (window.__clip.fail = false));
  await hand.getByRole("button", { name: "复制加载指令" }).click();
  await hand.getByText("已复制").waitFor();
  const copiedText = await page.evaluate(() => window.__clip.text);
  const shown = await page.locator(".agent-prompt").innerText();
  assert(copiedText === shown && copiedText.includes(`会话 ID：${A.id}`) && copiedText.includes(`令牌「交互读者 ${STAMP}」`), "copied the shown prompt");
  assert(!/cvt_|cvd_|\/dl\/|Bearer/.test(copiedText), "no credentials");
  assert(grants === 1, `retry copy did not grant again (${grants})`);
  await shot(page, "j2-2-copy-retried");
  ok("retry 复制加载指令: copied the exact prompt (conversation id, token name, no credentials); still exactly one grant request");

  // Escape closes the panel and focus returns to its header button.
  await hand.getByLabel("选择令牌").focus();
  await page.keyboard.press("Escape");
  await page.waitForTimeout(200);
  const panelGone = (await page.locator(".side-panel").count()) === 0;
  const afterPanel = await focused();
  assert(panelGone && afterPanel.includes("导出 / 智能体"), `Escape closes the panel, focus on its button: ${panelGone} ${afterPanel}`);
  if (SOFT && !panelGone) await page.locator(".side-panel").getByRole("button", { name: "关闭" }).click();
  ok("Escape in the panel closes it; focus returns to 导出 / 智能体");

  // ------------------------------------------------------------ journey 3: keyboard, typing, slow responses, composition
  await page.goto(`${BASE}/#/search`);
  const box = page.getByLabel("搜索关键词");
  await box.waitFor();
  assert((await focused()).includes("搜索关键词"), "search box focused on a fresh search page");
  const sent = [];
  const log = (req) => isSearch(req.url()) && sent.push(new URL(req.url()).searchParams.get("q"));
  page.on("request", log);
  await page.keyboard.type(`条目 ${STAMP}`, { delay: 40 });
  await results().first().waitFor();
  await page.waitForTimeout(500);
  assert(sent.length === 1 && sent[0] === `条目 ${STAMP}`, `rapid typing sends one request: ${JSON.stringify(sent)}`);
  ok(`rapid typing (${[...`条目 ${STAMP}`].length} keystrokes, 40 ms apart): one request, for the final text`);

  // Tab from the box reaches the first result; Enter opens it; Back focuses it again.
  let tabs = 0;
  while (!(await focused()).includes("#/c/") && tabs < 20) {
    await page.keyboard.press("Tab");
    tabs++;
  }
  const firstHref = await results().first().locator("a").getAttribute("href");
  assert((await focused()).includes(firstHref), `Tab reaches the first result after ${tabs} stops`);
  await page.keyboard.press("Enter");
  await page.locator(".msg.highlight").waitFor();
  await page.goBack();
  await results().first().waitFor();
  await page.waitForTimeout(300);
  assert((await focused()).includes(firstHref), `focus restored to the result after Back: ${await focused()}`);
  ok(`keyboard: ${tabs} Tab stops (filters) to the first result, Enter opens it, Back puts focus on it again`);

  // Slow responses: the old list is replaced by a loading state, the newest query wins.
  await page.route((u) => u.pathname === "/api/search", async (route) => {
    await new Promise((r) => setTimeout(r, 1200));
    await route.continue();
  });
  sent.length = 0;
  await box.fill(`条目 011 ${STAMP}`);
  await page.waitForTimeout(450);
  await box.fill(`条目 022 ${STAMP}`);
  await page.waitForTimeout(450);
  await box.fill(`条目 033 ${STAMP}`);
  await page.getByText("搜索中…").waitFor();
  await page.locator(".result-excerpt", { hasText: "条目 033" }).waitFor({ timeout: 8000 });
  await page.waitForTimeout(2600); // the older responses arrive
  const finalTexts = await results().locator(".result-excerpt").allInnerTexts();
  assert(finalTexts.length === 1 && finalTexts[0].includes("条目 033"), `newest query's results kept: ${finalTexts}`);
  ok(`slow responses (1.2 s each), queries changed 3× while in flight (${sent.length} requests): 搜索中… shown, only the newest query's result remains`);

  // Load more while slow, then switch to a cached query: the button must not stay stuck.
  await box.fill(`条目 ${STAMP}`); // cached from above
  await results().nth(19).waitFor();
  await page.getByRole("button", { name: "加载更多结果" }).click();
  await page.getByRole("button", { name: "加载中…" }).waitFor();
  await box.fill(`条目 033 ${STAMP}`); // cached: no request
  await page.locator(".result-excerpt", { hasText: "条目 033" }).waitFor();
  await box.fill(`条目 ${STAMP}`); // cached again, still 20 results and a next page
  await page.waitForTimeout(2500);
  const moreBtn = await page.locator(".search-results button.block").innerText().catch(() => "(none)");
  assert(moreBtn === "加载更多结果", `load-more button usable after switching queries: ${moreBtn}`);
  await page.unrouteAll({ behavior: "wait" });
  ok("加载更多 interrupted by a query change: the button is usable again (not stuck on 加载中…)");

  // Composition through Chromium's IME input path (emulated; not a real IME or keyboard).
  const cdp = await context.newCDPSession(page);
  await box.fill("");
  await page.waitForTimeout(500);
  sent.length = 0;
  await box.focus();
  for (const t of ["c", "ca", "cai", "cai'g", "cai'gou"]) {
    await cdp.send("Input.imeSetComposition", { text: t, selectionStart: t.length, selectionEnd: t.length });
    await page.waitForTimeout(150);
  }
  await page.waitForTimeout(700);
  const during = [...sent];
  // Enter while composing selects the candidate; it must not submit.
  await page.keyboard.press("Enter");
  await page.waitForTimeout(200);
  await cdp.send("Input.insertText", { text: "采购" });
  await page.waitForTimeout(150);
  await cdp.send("Input.imeSetComposition", { text: "he", selectionStart: 2, selectionEnd: 2 });
  await page.waitForTimeout(600);
  const during2 = [...sent];
  await cdp.send("Input.insertText", { text: "合同" });
  await page.waitForTimeout(900);
  assert((await box.inputValue()) === "采购合同", `value after composition: ${await box.inputValue()}`);
  assert(during.length === 0, `no request during composition: ${during}`);
  assert(during2.every((q) => q === "采购"), `between compositions only the committed text: ${during2}`);
  assert(sent.at(-1) === "采购合同" && !sent.some((q) => /[a-z']/.test(q)), `requests: ${JSON.stringify(sent)}`);
  ok(`composition (CDP imeSetComposition/insertText): pinyin never sent, Enter during composition did not submit; requests ${JSON.stringify(sent)}`);

  // ------------------------------------------------------------ journey 5: reading position
  const R = await newConv(`阅读位置 ${STAMP}`);
  for (let i = 1; i <= 120; i++) await sendMsg(R.id, `段落 ${String(i).padStart(3, "0")} ${STAMP}` + (i % 7 === 0 ? "\n较长的一段：" + "内容".repeat(60) : ""));
  const go = async (hash) => page.evaluate((h) => (location.hash = h), hash); // same tab, same app state
  const firstVisible = () => page.evaluate(() => {
    const st = document.querySelector(".stream"), top = st.getBoundingClientRect().top;
    const m = [...st.querySelectorAll(".msg")].find((n) => n.getBoundingClientRect().bottom > top + 1);
    return { seq: Number(m.id.slice(4)), offset: Math.round(m.getBoundingClientRect().top - top), atBottom: st.scrollHeight - st.scrollTop - st.clientHeight < 4, count: st.querySelectorAll(".msg").length };
  });
  await go(`#/c/${R.id}`);
  await page.locator(".msg", { hasText: `段落 120 ${STAMP}` }).waitFor();
  while (!(await page.locator("#msg-50").count())) {
    await page.getByRole("button", { name: "加载更早的消息" }).click();
    await page.getByRole("button", { name: "加载更早的消息" }).or(page.locator("#msg-1")).first().waitFor();
    await page.waitForTimeout(200);
  }
  // Read #50: put it 90 px below the top of the stream, as a user scrolling would.
  await page.locator(".stream").evaluate((st) => {
    const n = document.getElementById("msg-50");
    st.scrollTop += n.getBoundingClientRect().top - st.getBoundingClientRect().top - 90;
  });
  await page.waitForTimeout(400);
  const reading = await firstVisible();
  await shot(page, "j5-1-reading-old-passage-in-R");
  await go(`#/c/${B.id}`);
  await page.locator(".conv-header h2", { hasText: `交互演示 B ${STAMP}` }).waitFor();
  for (let i = 121; i <= 170; i++) await sendMsg(R.id, `段落 ${i} ${STAMP} 离开期间到达`);
  await page.locator(".sidebar").getByText(`阅读位置 ${STAMP}`).click();
  await page.locator(".conv-header h2", { hasText: `阅读位置 ${STAMP}` }).waitFor();
  await page.waitForFunction((seq) => {
    const st = document.querySelector(".stream"), n = document.getElementById(`msg-${seq}`);
    return n && Math.abs(n.getBoundingClientRect().top - st.getBoundingClientRect().top) < 400;
  }, reading.seq, { timeout: 15000 }).catch(async (error) => {
    console.error("Reading position", reading, "after return", await firstVisible());
    throw error;
  });
  await page.waitForTimeout(500);
  const returned = await firstVisible();
  await shot(page, "j5-2-returned-to-same-passage");
  assert(returned.seq === reading.seq && Math.abs(returned.offset - reading.offset) <= 2, `same passage: was ${JSON.stringify(reading)}, now ${JSON.stringify(returned)}`);
  assert(await page.locator("#msg-170").count(), "the 50 new messages are loaded too");
  ok(`reading #${reading.seq} (offset ${reading.offset}px) in R, visited B, 50 new messages arrived (latest page no longer reaches it); back in R: #${returned.seq} at ${returned.offset}px`);

  // The remembered message is gone (simulated: hidden from this browser's responses; Convault has
  // no message deletion yet): the nearest surviving message takes its place.
  await go(`#/c/${B.id}`);
  await page.locator(".conv-header h2", { hasText: `交互演示 B ${STAMP}` }).waitFor();
  const gone = reading.seq;
  await page.route((u) => u.pathname === `/api/conversations/${R.id}/messages`, async (route) => {
    const resp = await route.fetch();
    const body = await resp.json();
    body.items = body.items.filter((m) => m.seq !== gone);
    await route.fulfill({ response: resp, json: body });
  });
  await go(`#/c/${R.id}`);
  await page.waitForFunction((seq) => {
    const st = document.querySelector(".stream"), n = document.getElementById(`msg-${seq}`);
    return n && Math.abs(n.getBoundingClientRect().top - st.getBoundingClientRect().top) < 3;
  }, gone + 1, { timeout: 15000 });
  const fallback = await firstVisible();
  assert(fallback.seq === gone + 1 && !(await page.locator(`#msg-${gone}`).count()), `fallback: ${JSON.stringify(fallback)}`);
  await page.unrouteAll({ behavior: "wait" });
  ok(`remembered #${gone} missing (simulated deletion): opened at the nearest surviving message #${fallback.seq}, top of the stream`);

  // An explicit target wins over the remembered position.
  await go(`#/search`);
  const q5 = `段落 160 ${STAMP}`;
  const r5 = page.waitForResponse((r) => isSearch(r.url()) && new URL(r.url()).searchParams.get("q") === q5);
  await page.getByLabel("搜索关键词").fill(q5);
  await r5;
  await page.locator(`.result-list a[href="#/c/${R.id}/m/160"]`).click();
  await page.locator("#msg-160.highlight").waitFor();
  await page.waitForTimeout(300);
  const box160 = await page.locator("#msg-160").boundingBox();
  const st = await page.locator(".stream").boundingBox();
  assert(box160.y >= st.y && box160.y + box160.height <= st.y + st.height, "search target visible, not the remembered passage");
  ok("search result #160 in R opened at #160 (highlighted), not at the remembered passage");

  // A conversation left at the bottom shows the latest messages on return, new ones included.
  await go(`#/c/${A.id}`);
  await page.locator(".conv-header h2", { hasText: `交互演示 A ${STAMP}` }).waitFor();
  await page.waitForTimeout(500);
  const leftA = await firstVisible();
  await go(`#/c/${B.id}`);
  await page.locator(".conv-header h2", { hasText: `交互演示 B ${STAMP}` }).waitFor();
  for (let i = 1; i <= 3; i++) await sendMsg(A.id, `离开后的新消息 ${i} ${STAMP}`);
  await page.goBack(); // B → A (history)
  await page.locator(".msg", { hasText: `离开后的新消息 3 ${STAMP}` }).waitFor();
  await page.waitForTimeout(500);
  const backA = await firstVisible();
  await shot(page, "j5-3-back-at-bottom-with-new-messages");
  assert(leftA.atBottom && backA.atBottom, `bottom kept: ${JSON.stringify(leftA)} → ${JSON.stringify(backA)}`);
  assert(await page.locator(".msg", { hasText: `离开后的新消息 3 ${STAMP}` }).isVisible(), "newest message visible");
  ok("A left at the bottom; 3 messages arrived meanwhile; back in A: at the bottom with the newest message visible");

  // ------------------------------------------------------------ journey 6: 跳到搜索结果
  await go(`#/search`);
  await page.getByLabel("搜索关键词").fill("");
  const q6 = `条目 ${STAMP}`;
  await page.getByLabel("搜索关键词").focus();
  await page.keyboard.type(q6);
  await page.locator(".result-excerpt", { hasText: "条目 044" }).waitFor(); // newest first (may come from the tab's cache)
  await page.keyboard.press("Tab");
  const onJump = await focused();
  await page.keyboard.press("Enter");
  const first6 = await results().first().locator("a").getAttribute("href");
  const onFirst = await focused();
  await shot(page, "j6-1-first-result-focused");
  assert(onJump.includes("跳到搜索结果") && onFirst.includes(first6), `Tab → ${onJump}; Enter → ${onFirst}`);
  await page.keyboard.press("Enter");
  await page.locator(".msg.highlight").waitFor();
  assert(page.url().endsWith(first6), page.url());
  ok(`keyboard: typed the query, 1× Tab → 跳到搜索结果, Enter → first result focused, Enter → opened ${first6} (no filter controls passed)`);
  await page.goBack();
  await results().first().waitFor();
  await page.getByLabel("搜索关键词").focus();
  await page.keyboard.press("End");
  await page.keyboard.press("ArrowDown");
  assert((await focused()).includes(first6), `↓ from the box: ${await focused()}`);
  ok("shortcut: ↓ at the end of the search box also moves to the first result");

  // Results updating while typing / composing never move the focus or break the composition.
  await page.route((u) => u.pathname === "/api/search", async (route) => {
    await new Promise((r) => setTimeout(r, 1200));
    await route.continue();
  });
  const box6 = page.getByLabel("搜索关键词");
  await box6.fill(`条目 044 ${STAMP} `);
  const arrived = page.waitForResponse((r) => isSearch(r.url()));
  await page.waitForTimeout(450); // request in flight
  await box6.focus();
  await page.keyboard.press("End");
  await cdp.send("Input.imeSetComposition", { text: "tian", selectionStart: 4, selectionEnd: 4 });
  await arrived;
  await page.locator(".result-excerpt", { hasText: "条目 044" }).waitFor(); // results updated mid-composition
  const mid = await page.evaluate(() => ({ focus: document.activeElement?.getAttribute("aria-label"), value: document.activeElement?.value }));
  await cdp.send("Input.imeSetComposition", { text: "tianchong", selectionStart: 9, selectionEnd: 9 });
  await cdp.send("Input.insertText", { text: "填充" });
  await page.locator(".result-excerpt", { hasText: "填充" }).first().waitFor({ timeout: 8000 });
  const end6 = await page.evaluate(() => ({ focus: document.activeElement?.getAttribute("aria-label"), value: document.activeElement?.value }));
  await page.unrouteAll({ behavior: "wait" });
  assert(mid.focus === "搜索关键词" && mid.value === `条目 044 ${STAMP} tian`, `mid-composition: ${JSON.stringify(mid)}`);
  assert(end6.focus === "搜索关键词" && end6.value === `条目 044 ${STAMP} 填充`, `after commit: ${JSON.stringify(end6)}`);
  ok(`results updated while a composition was open (“tian”): focus stayed in the box, composition continued and committed “${end6.value}”`);

  // ------------------------------------------------------------ journey 4: phone-sized viewports
  const phone = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 3, isMobile: true, hasTouch: true, locale: "zh-CN", storageState: await context.storageState() });
  const ph = await phone.newPage();
  ph.on("pageerror", (e) => console.error("phone page error:", e.message));
  await ph.goto(`${BASE}/#/search?q=${encodeURIComponent(`${STAMP}`)}&types=attachment`);
  await results(ph).first().waitFor();
  let o = await overflowX(ph);
  assert(o.page <= 0 && o.wide.length === 0, `search results with the long filename fit: ${JSON.stringify(o)}`);
  await shot(ph, "j4-1-phone-search-long-filename");
  await ph.locator(`.result-list a[href$="/a/${longAtt.id}"]`).click();
  await ph.locator(`#att-${longAtt.id}.att-highlight`).waitFor();
  o = await overflowX(ph);
  assert(o.page <= 0 && o.wide.length === 0, `conversation with the long filename fits: ${JSON.stringify(o)}`);
  const fullName = (sel) => ph.locator(sel).first().evaluate((el) => ({ fits: el.scrollWidth <= el.clientWidth + 1, text: el.textContent }));
  let fn = await fullName(`#att-${longAtt.id} .file-name`);
  assert(fn.fits && fn.text === LONG_NAME, `whole file name shown in the message: ${JSON.stringify(fn)}`);
  await shot(ph, "j4-2-phone-source-attachment");
  await ph.getByRole("button", { name: "文件", exact: true }).click();
  await ph.locator(".side-panel").getByText(STAMP, { exact: false }).first().waitFor();
  o = await overflowX(ph);
  assert(o.page <= 0 && o.wide.length === 0, `file drawer fits: ${JSON.stringify(o)}`);
  fn = await fullName(`.file-drawer .file-name`);
  assert(fn.fits && fn.text === LONG_NAME, `whole file name shown in the drawer: ${JSON.stringify(fn)}`);
  await shot(ph, "j4-3-phone-file-drawer");
  await ph.locator(".side-panel").getByRole("button", { name: "关闭" }).click();
  ok(`phone 390×844: attachment result, the message and the file drawer show the whole ${[...LONG_NAME].length}-character name (wrapped), no horizontal overflow`);

  // Short viewport (as when the on-screen keyboard is open): the results must still get room.
  await ph.setViewportSize({ width: 390, height: 420 });
  await ph.goto(`${BASE}/#/search?q=${encodeURIComponent(`条目 ${STAMP}`)}`);
  await results(ph).first().waitFor();
  await shot(ph, "j4-4-phone-short-viewport-search");
  // The form takes most of a short screen; scrolling must give the results (almost) all of it.
  await ph.locator(".result-list > li").nth(5).scrollIntoViewIfNeeded();
  const room = await ph.evaluate(() => {
    const r = document.querySelector(".result-list").getBoundingClientRect();
    return { visible: Math.round(Math.min(r.bottom, innerHeight) - Math.max(r.top, 0)), vh: innerHeight };
  });
  await shot(ph, "j4-4b-phone-short-viewport-scrolled");
  assert(await ph.locator(".result-list > li").nth(5).isVisible(), "results reachable");
  assert(room.visible >= room.vh - 40, `results fill the screen once scrolled: ${JSON.stringify(room)}`);
  ok(`phone 390×420: the page scrolls past the filters; results then fill ${room.visible}px of ${room.vh}px`);

  // The grant dialog on a short phone viewport.
  await ph.goto(`${BASE}/#/c/${B.id}`);
  await ph.locator(".msg").first().waitFor();
  await ph.getByRole("button", { name: "会话操作" }).click();
  await ph.getByRole("menuitem", { name: "导出 / 智能体" }).click();
  const phand = ph.locator("section.handoff");
  await phand.getByLabel("选择令牌").selectOption(reader.id);
  await phand.locator(".token-card").getByRole("button", { name: "授权给智能体" }).click();
  const confirmBtn = phand.getByRole("button", { name: "确认授权" });
  await confirmBtn.scrollIntoViewIfNeeded();
  const box2 = await confirmBtn.boundingBox();
  assert(box2 && box2.y >= 0 && box2.y + box2.height <= 420 && box2.height >= 36, `确认授权 reachable and tappable: ${JSON.stringify(box2)}`);
  o = await overflowX(ph);
  assert(o.page <= 0 && o.wide.length === 0, `grant dialog fits: ${JSON.stringify(o)}`);
  await shot(ph, "j4-5-phone-short-grant-confirm");
  await phand.getByRole("button", { name: "取消" }).click();
  ok(`phone 390×420: grant confirmation fits, 确认授权 reachable (${Math.round(box2.height)} px tall); cancelled`);

  await ph.setViewportSize({ width: 390, height: 844 });
  await ph.goto(`${BASE}/#/c/${A.id}`);
  await ph.locator(".msg").first().waitFor();
  await ph.locator('.composer input[type="file"]').setInputFiles({ name: LONG_NAME, mimeType: "application/pdf", buffer: Buffer.from("x") });
  await ph.locator(".pending.done").waitFor();
  o = await overflowX(ph);
  assert(o.page <= 0 && o.wide.length === 0, `pending list with the long name fits: ${JSON.stringify(o)}`);
  await shot(ph, "j4-6-phone-pending-long-name");
  await ph.locator(".pending").getByRole("button", { name: /移除/ }).click();
  await phone.close();
  ok("phone: pending upload row with the long name truncates inside the composer");

  if (failures.length) throw new Error(`${failures.length} CHECK(S) FAILED`);
  console.log(`ALL ${step} CHECKS PASSED`);
} catch (e) {
  await shot(page, "interaction-failure").catch(() => {});
  throw e;
} finally {
  for (const id of cleanup.tokens) await call("DELETE", `/api/tokens/${id}`).catch(() => {});
  for (const id of cleanup.convs) await call("DELETE", `/api/conversations/${id}`).catch(() => {});
  console.log(`cleanup: deleted ${cleanup.convs.length} test conversation(s), revoked ${cleanup.tokens.length} test token(s)`);
  await context.close();
  await browser.close();
}
