// Message counts while the web app is open and a Recorder appends notes from outside (MCP).
// Compares the persisted count (all messages, paged through the API) with the conversation-list
// response, the detail response, the sidebar and the conversation header, and measures how long an
// external write takes to appear: in the selected conversation, in another conversation of the
// sidebar, and after returning to a background tab. A retried append (same idempotency_key) must count
// once. The reader's scroll position, draft and a running upload must survive the refreshes.
// Synthetic data with a random stamp; deletes its conversations and revokes its token at the end.
//   BASE_URL=... ADMIN_PASSWORD=... [SOFT=1] [SHOTS_DIR=...] node counts-e2e.mjs
// A background tab is emulated: Playwright keeps every page visible (also headed, also across tabs),
// so the test overrides document.hidden / visibilityState and dispatches visibilitychange, the event
// a real browser fires when the tab is hidden and shown again. Timers keep running meanwhile.
import { chromium } from "playwright";
import crypto from "node:crypto";
import fs from "node:fs";

const BASE = process.env.BASE_URL ?? "http://127.0.0.1:8080";
const PASSWORD = process.env.ADMIN_PASSWORD;
const SHOTS = process.env.SHOTS_DIR;
const STAMP = "N" + crypto.randomBytes(3).toString("hex").toUpperCase();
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
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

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
const key = () => "k-" + crypto.randomBytes(8).toString("hex");

const browser = await chromium.launch();
const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, locale: "zh-CN" });
// Main-thread tasks over 50 ms: while one runs, the 5 s message poll cannot fire (step 1 accounts for them).
await context.addInitScript(() => {
  window.__long = [];
  try {
    new PerformanceObserver((l) => { for (const e of l.getEntries()) window.__long.push([performance.timeOrigin + e.startTime, e.duration]); }).observe({ type: "longtask", buffered: true });
  } catch { /* not supported: counted as none */ }
});
const page = await context.newPage();
// The app's own polls for new messages (limit=100; this test reads counts with limit=200), as answered.
const appPolls = [];
page.on("response", async (r) => {
  const u = new URL(r.url());
  if (r.request().method() === "GET" && /\/messages$/.test(u.pathname) && u.searchParams.get("after_seq") && u.searchParams.get("limit") === "100")
    appPolls.push({ t: Date.now(), conv: u.pathname.split("/")[3], body: await r.text().catch(() => "") });
});
page.on("pageerror", (e) => console.error("page error:", e.message));
const cleanup = { convs: [], tokens: [] };
const csrf = async () => (await context.cookies(BASE)).find((x) => x.name === "__Host-cv_csrf" || x.name === "cv_csrf")?.value ?? "";
const call = async (method, path, data) => page.request.fetch(`${BASE}${path}`, { method, data, headers: { "X-CSRF-Token": await csrf() } });
const json = async (method, path, data) => {
  const r = await call(method, path, data);
  if (!r.ok()) throw new Error(`${method} ${path}: ${r.status()} ${await r.text()}`);
  return r.json();
};

// Every count the server and the page report for one conversation.
async function serverCounts(cid) {
  let persisted = 0, after = 0;
  for (;;) {
    const r = await json("GET", `/api/conversations/${cid}/messages?after_seq=${after}&limit=200`);
    persisted += r.items.length;
    if (!r.items.length || !r.has_more) break;
    after = r.items.at(-1).seq;
  }
  const list = (await json("GET", "/api/conversations?archived=exclude&limit=100")).items.find((c) => c.id === cid)?.message_count;
  const detail = (await json("GET", `/api/conversations/${cid}`)).message_count;
  return { persisted, list, detail };
}
const uiCounts = (cid, p = page) => p.evaluate((id) => {
  const n = (el) => (el ? Number((el.textContent.match(/(\d+) 条消息/) ?? [])[1]) : null);
  return {
    // The row's counts are in its tooltip; the visible line is the latest message.
    sidebar: ((t) => (t ? Number((t.match(/(\d+) 条消息/) ?? [])[1]) : null))(document.querySelector(`.conv-item[href="#/c/${id}"]`)?.getAttribute("title")),
    header: location.hash.startsWith(`#/c/${id}`) ? n(document.querySelector(".title-wrap .header-counts")) : null,
    loaded: location.hash.startsWith(`#/c/${id}`) ? document.querySelectorAll(".stream .msg").length : null,
  };
}, cid);
// Time from `t0` until the UI shows `want` (sidebar, and header when `withHeader`); null on timeout.
async function until(cid, want, t0, { withHeader = true, timeout = 25000 } = {}) {
  const seen = { sidebar: null, header: withHeader ? null : 0 };
  while (Date.now() - t0 < timeout) {
    const u = await uiCounts(cid);
    if (seen.sidebar === null && u.sidebar === want) seen.sidebar = Date.now() - t0;
    if (seen.header === null && u.header === want) seen.header = Date.now() - t0;
    if (seen.sidebar !== null && seen.header !== null) break;
    await sleep(100);
  }
  return seen;
}
const firstVisible = () => page.evaluate(() => {
  const st = document.querySelector(".stream"), top = st.getBoundingClientRect().top;
  const m = [...st.querySelectorAll(".msg")].find((x) => x.getBoundingClientRect().bottom > top + 1);
  return { seq: Number(m.id.slice(4)), offset: Math.round(m.getBoundingClientRect().top - top) };
});

try {
  // Model a suspended background connection. Otherwise live SSE can update
  // both counts even when polling is suspended, bypassing the resume path.
  await page.addInitScript(() => {
    window.EventSource = class extends EventSource {
      constructor(...args) {
        super(...args);
        document.addEventListener("visibilitychange", () => {
          if (document.hidden) this.close();
        });
      }
    };
  });
  await page.goto(BASE);
  await page.locator('input[autocomplete="username"]').fill(process.env.ADMIN_USERNAME ?? "admin");
  await page.getByLabel("密码").fill(PASSWORD);
  await page.getByRole("button", { name: "登录" }).click();
  await page.locator(".sidebar").waitFor();
  const cfg = await json("GET", "/api/config");

  // ------------------------------------------------------------ fixtures
  await page.goto(`${BASE}/#/settings/tokens`);
  await page.locator(".settings-page-head").getByRole("button", { name: "创建令牌" }).click(); // the form is its own view
  const form = page.locator(".token-form");
  await form.getByPlaceholder("如 Codex 笔记本").fill(`计数测试 ${STAMP}`);
  await form.getByRole("button", { name: "记录员（Recorder）" }).click();
  await form.getByRole("button", { name: "创建令牌" }).click();
  await page.locator(".notice", { hasText: `计数测试 ${STAMP}` }).waitFor();
  await page.locator(".bot-connect summary").click();
  const REC = (await page.locator(".notice .copy-box").innerText()).trim();
  cleanup.tokens.push(await page.locator("[data-token-id]", { hasText: `计数测试 ${STAMP}` }).getAttribute("data-token-id"));
  const S = await mcp(REC, "create_conversation", { title: `计数 S ${STAMP}`, idempotency_key: key() });
  const O = await mcp(REC, "create_conversation", { title: `计数 O ${STAMP}`, idempotency_key: key() });
  assert(!S.error && !O.error, `recorder created conversations: ${S.error ?? ""} ${O.error ?? ""}`);
  cleanup.convs.push(S.conversation_id, O.conversation_id);
  const sid = S.conversation_id, oid = O.conversation_id;
  for (let i = 1; i <= 60; i++) await json("POST", `/api/conversations/${sid}/messages`, { text: `历史 ${String(i).padStart(2, "0")} ${STAMP}` + (i % 5 === 0 ? "\n" + "较长的内容".repeat(30) : "") });
  for (let i = 1; i <= 5; i++) await json("POST", `/api/conversations/${oid}/messages`, { text: `O 的消息 ${i} ${STAMP}` });
  ok(`fixtures (stamp ${STAMP}): Recorder token; it created S and O; S has 60 messages, O has 5`);

  // Every list and detail response the page receives, to see which one the UI is showing.
  const seen = [];
  page.on("response", async (r) => {
    const u = new URL(r.url());
    if (r.request().method() !== "GET" || !r.ok()) return;
    try {
      if (u.pathname === "/api/conversations") {
        const items = (await r.json()).items;
        seen.push({ t: Date.now(), kind: "list", s: items.find((c) => c.id === sid)?.message_count, o: items.find((c) => c.id === oid)?.message_count });
      } else if (u.pathname === `/api/conversations/${sid}`) {
        seen.push({ t: Date.now(), kind: "detail", s: (await r.json()).message_count });
      }
    } catch { /* page navigated */ }
  });

  // ------------------------------------------------------------ baseline: one counting rule
  await page.goto(`${BASE}/#/c/${sid}`);
  await page.reload(); // the sidebar then lists the Recorder's new conversations
  await page.locator(".msg", { hasText: `历史 60 ${STAMP}` }).waitFor();
  await page.waitForTimeout(500);
  let srv = await serverCounts(sid), ui = await uiCounts(sid);
  assert(srv.persisted === 60 && srv.list === 60 && srv.detail === 60, `server counts ${JSON.stringify(srv)}`);
  assert(ui.sidebar === 60 && ui.header === 60 && ui.loaded < 60, `UI ${JSON.stringify(ui)}`);
  ok(`baseline S: persisted ${srv.persisted}, list ${srv.list}, detail ${srv.detail}; sidebar ${ui.sidebar}, header ${ui.header} with only ${ui.loaded} messages loaded (the total, not the loaded page)`);

  // The reader is in the middle of S: an older passage, an unsent draft and a running upload.
  await page.route("**/api/upload-sessions/*/chunks/*", async (route) => {
    await sleep(2500);
    await route.continue();
  });
  await page.locator(".stream").evaluate((st) => {
    const n = document.getElementById("msg-30");
    st.scrollTop += n.getBoundingClientRect().top - st.getBoundingClientRect().top - 60;
  });
  await page.waitForTimeout(300);
  const DRAFT = `草稿：读到一半 ${STAMP}`;
  await page.locator(".composer textarea").fill(DRAFT);
  // Chosen from a file on disk, as from the file picker. Handing Playwright an in-memory buffer instead blocks
  // the page's main thread for 6 s+ while it is copied in (measured 2026-11-14), which no user meets.
  const UPLOAD = `/tmp/上传中-${STAMP}.bin`;
  fs.writeFileSync(UPLOAD, Buffer.alloc(cfg.upload_chunk_bytes * 4 + 99, 3));
  await page.locator('.composer input[type="file"]').setInputFiles(UPLOAD);
  await page.locator(".pending.uploading").waitFor();
  const reading = await firstVisible();

  // ------------------------------------------------------------ 1. selected conversation
  let t0 = Date.now();
  const k1 = key();
  const a1 = await mcp(REC, "append_message", { conversation_id: sid, text: `外部笔记 1 ${STAMP}`, idempotency_key: k1 });
  assert(!a1.error && a1.replayed === false, `append 1: ${JSON.stringify(a1)}`);
  const tAppended = Date.now();
  const lat1 = await until(sid, 61, t0);
  srv = await serverCounts(sid);
  ui = await uiCounts(sid);
  await shot(page, "c1-selected-after-external-append");
  assert(srv.persisted === 61 && srv.list === 61 && srv.detail === 61, `server after append 1 ${JSON.stringify(srv)}`);
  // The app's contract: the next 5 s poll returns the note and the header and sidebar follow at once. So the
  // wait is measured from that poll, and the poll may come up to one interval after the append, later only by
  // main-thread tasks that kept the timer from firing (the upload's hashing runs meanwhile, ~1.5 s per chunk).
  const delivered = appPolls.find((p) => p.conv === sid && p.t >= tAppended && p.body.includes(a1.message_id));
  const blocked = Math.round((await page.evaluate(() => window.__long)).filter(([st, d]) => st + d > tAppended && st < (delivered?.t ?? Infinity)).reduce((n, [st, d]) => n + d - Math.max(0, tAppended - st), 0));
  const pollAfter = delivered ? delivered.t - tAppended : null;
  const timing = `append ${tAppended - t0} ms, then the poll that returned it after ${pollAfter} ms (main thread blocked ${blocked} ms meanwhile), header ${lat1.header === null ? "never" : lat1.header - (tAppended - t0) - pollAfter} ms and sidebar ${lat1.sidebar === null ? "never" : lat1.sidebar - (tAppended - t0) - pollAfter} ms after it`;
  assert(delivered, `no app poll returned the note within 25 s (${timing})`);
  assert(pollAfter <= 5000 + blocked + 500, `the poll came later than one interval allows: ${timing}`);
  assert(lat1.header !== null && lat1.header - (tAppended - t0) - pollAfter <= 1000, `header did not follow the poll: ${timing}`);
  assert(lat1.sidebar !== null && lat1.sidebar - (tAppended - t0) - pollAfter <= 1500, `sidebar did not follow the poll: ${timing}`);
  ok(`Recorder appended to the selected S: persisted/list/detail 61; header after ${lat1.header} ms, sidebar after ${lat1.sidebar} ms (${timing})`);
  const kept = await firstVisible();
  assert(kept.seq === reading.seq && Math.abs(kept.offset - reading.offset) <= 2, `reading position ${JSON.stringify(reading)} → ${JSON.stringify(kept)}`);
  assert((await page.locator(".composer textarea").inputValue()) === DRAFT, "draft kept");
  assert(await page.locator(".pending", { hasText: `上传中-${STAMP}.bin` }).count(), "upload still listed");
  ok(`while it refreshed: still reading #${kept.seq} at ${kept.offset}px (was ${reading.offset}px), draft and the running upload kept`);

  // ------------------------------------------------------------ 2. retry with the same key
  const retry = await mcp(REC, "append_message", { conversation_id: sid, text: `外部笔记 1 ${STAMP}`, idempotency_key: k1 });
  assert(!retry.error && retry.replayed === true && retry.message_id === a1.message_id, `retry: ${JSON.stringify(retry)}`);
  const k2 = key();
  const both = await Promise.all([1, 2].map(() => mcp(REC, "append_message", { conversation_id: sid, text: `外部笔记 2 ${STAMP}`, idempotency_key: k2 })));
  assert(both.every((r) => !r.error) && both[0].message_id === both[1].message_id && both.filter((r) => r.replayed).length === 1, `concurrent same key: ${JSON.stringify(both)}`);
  t0 = Date.now();
  const lat2 = await until(sid, 62, t0);
  await page.waitForTimeout(16000); // one more round of both polls: nothing may count twice
  srv = await serverCounts(sid);
  ui = await uiCounts(sid);
  const texts = await page.locator(".stream .msg", { hasText: `外部笔记 ${"1"} ${STAMP}` }).count();
  assert(srv.persisted === 62 && srv.list === 62 && srv.detail === 62 && ui.sidebar === 62 && ui.header === 62, `after retries: server ${JSON.stringify(srv)}, UI ${JSON.stringify(ui)}`);
  assert(texts === 1, `note 1 shown ${texts}×`);
  ok(`same idempotency_key retried (sequentially, then twice at once with a second key): replayed, same message_id; count rose by exactly 1 each → 62 everywhere (header ${lat2.header} ms, sidebar ${lat2.sidebar} ms), stable 16 s later`);

  // ------------------------------------------------------------ 3. another conversation in the sidebar
  t0 = Date.now();
  const a3 = await mcp(REC, "append_message", { conversation_id: oid, text: `给 O 的外部笔记 ${STAMP}`, idempotency_key: key() });
  assert(!a3.error, `append O: ${JSON.stringify(a3)}`);
  const lat3 = await until(oid, 6, t0, { withHeader: false });
  const srvO = await serverCounts(oid);
  assert(srvO.persisted === 6 && srvO.list === 6 && srvO.detail === 6, `server O ${JSON.stringify(srvO)}`);
  assert(lat3.sidebar !== null && lat3.sidebar <= 16000, `sidebar O converged on 6 (${lat3.sidebar} ms)`);
  ok(`Recorder appended to O (not selected): persisted/list/detail 6; sidebar after ${lat3.sidebar} ms`);

  // ------------------------------------------------------------ 4. returning to a background tab
  const setHidden = (h) => page.evaluate((h) => {
    Object.defineProperty(document, "hidden", { configurable: true, get: () => h });
    Object.defineProperty(document, "visibilityState", { configurable: true, get: () => (h ? "hidden" : "visible") });
    document.dispatchEvent(new Event("visibilitychange"));
  }, h);
  await setHidden(true);
  const vis = await page.evaluate(() => document.visibilityState);
  await mcp(REC, "append_message", { conversation_id: sid, text: `离开期间 S ${STAMP}`, idempotency_key: key() });
  await mcp(REC, "append_message", { conversation_id: oid, text: `离开期间 O ${STAMP}`, idempotency_key: key() });
  await sleep(20000); // longer than both polls: a hidden tab does not poll
  const before = await uiCounts(sid), beforeO = await uiCounts(oid);
  t0 = Date.now();
  await setHidden(false);
  const lat4 = await until(sid, 63, t0);
  const lat4o = await until(oid, 7, t0, { withHeader: false });
  await shot(page, "c4-returned-to-tab");
  assert(vis === "hidden", `page hidden (${vis})`);
  assert(before.sidebar === 62 && beforeO.sidebar === 6, `hidden page kept the old counts (${JSON.stringify(before)}, O ${beforeO.sidebar})`);
  assert(lat4.header !== null && lat4.header <= 1500 && lat4.sidebar !== null && lat4.sidebar <= 1500, `S on return: ${JSON.stringify(lat4)}`);
  assert(lat4o.sidebar !== null && lat4o.sidebar <= 1500, `O on return: ${JSON.stringify(lat4o)}`);
  ok(`background tab (emulated: hidden for 20 s, it did not poll) while S and O got a note each; on return S header ${lat4.header} ms, S sidebar ${lat4.sidebar} ms, O sidebar ${lat4o.sidebar} ms`);
  const kept4 = await firstVisible();
  assert(kept4.seq === reading.seq && Math.abs(kept4.offset - reading.offset) <= 2, `reading position after return ${JSON.stringify(kept4)}`);
  assert((await page.locator(".composer textarea").inputValue()) === DRAFT, "draft kept after return");
  await page.locator(".pending.done", { hasText: `上传中-${STAMP}.bin` }).waitFor({ timeout: 30000 });
  ok(`after return: still reading #${kept4.seq} at ${kept4.offset}px, draft kept, the upload finished into S's composer`);

  // Which responses the page saw (the UI follows the newest; none is older than one it already showed).
  const t00 = seen[0]?.t ?? 0;
  console.log("responses seen (ms, kind, S, O):", seen.map((x) => `${x.t - t00} ${x.kind} ${x.s ?? "-"}${x.kind === "list" ? " " + (x.o ?? "-") : ""}`).join(" | "));
} catch (e) {
  console.error(e);
  failures.push(String(e.message ?? e));
} finally {
  fs.rmSync(`/tmp/上传中-${STAMP}.bin`, { force: true });
  await page.unrouteAll({ behavior: "ignoreErrors" }).catch(() => {});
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
