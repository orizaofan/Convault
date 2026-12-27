// Observed activity in Settings → 令牌 and 管家, and the quiet sidebar entry, on synthetic fixtures.
// Two phases around a few SQL edits that only a test can make (an old check-in, an expired token, a long
// overdue pass); the wrapper runs them:
//   PHASE=setup … node agent-activity-e2e.mjs   → writes $SHOTS_DIR/activity-fixtures.json
//   (SQL on the test database: see the wrapper)
//   PHASE=check … node agent-activity-e2e.mjs   → checks every state, restores the Steward, cleans up
//   BASE_URL=... ADMIN_PASSWORD=... SHOTS_DIR=... STAMP=...
import { chromium } from "playwright";
import crypto from "node:crypto";
import fs from "node:fs";

const BASE = process.env.BASE_URL;
const SHOTS = process.env.SHOTS_DIR ?? "/tmp";
const STAMP = process.env.STAMP ?? crypto.randomBytes(3).toString("hex");
const FIX = `${SHOTS}/activity-fixtures.json`;
const EXECUTOR = ["read", "append_messages", "upload_attachments", "execute_work"];
let step = 0;
const ok = (m) => console.log(`✓ ${++step}. ${m}`);
function assert(c, msg) {
  if (!c) throw new Error(`ASSERTION FAILED: ${msg}`);
}
const key = () => "k-" + crypto.randomBytes(8).toString("hex");
let rpc = 0;
async function mcp(token, name, args = {}) {
  const r = await fetch(`${BASE}/mcp`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: ++rpc, method: "tools/call", params: { name, arguments: args } }),
  });
  const res = (await r.json()).result;
  if (res.isError) throw new Error(`${name}: ${res.content.map((c) => c.text).join(" ")}`);
  return res.structuredContent;
}
const checkIn = (token, n) =>
  mcp(token, "report_executor_status", { status: { convault_executor_status: 1, host_id: String(n).padStart(32, "c"), capabilities: ["text"], max_concurrent: 2, measurements: { unavailable: [] }, workload: {} } });

const browser = await chromium.launch();
async function session(viewport, extra = {}) {
  const ctx = await browser.newContext({ viewport, locale: "zh-CN", ...extra });
  const page = await ctx.newPage();
  await page.goto(BASE);
  await page.locator('input[autocomplete="username"]').fill(process.env.ADMIN_USERNAME ?? "admin");
  await page.getByLabel("密码").fill(process.env.ADMIN_PASSWORD);
  await page.getByRole("button", { name: "登录" }).click();
  await page.locator(".sidebar").waitFor();
  const csrf = async () => (await ctx.cookies(BASE)).find((x) => x.name.endsWith("cv_csrf"))?.value ?? "";
  const json = async (method, path, data) => {
    const r = await page.request.fetch(`${BASE}${path}`, { method, data, headers: { "X-CSRF-Token": await csrf() } });
    if (!r.ok()) throw new Error(`${method} ${path}: ${r.status()} ${await r.text()}`);
    return r.json();
  };
  return { ctx, page, json };
}
const overflow = (p) => p.evaluate(() => document.documentElement.scrollWidth - innerWidth);
const shot = (p, n) => p.screenshot({ path: `${SHOTS}/${n}.png`, fullPage: true });

const { page, json } = await session({ width: 1440, height: 900 });
try {
  if (process.env.PHASE === "setup") {
    const conv = await json("POST", "/api/conversations", { title: `活动状态 ${STAMP}` });
    const tok = (name, permissions = EXECUTOR) => json("POST", "/api/tokens", { name: `${name} ${STAMP}`, conversation_ids: [conv.id], permissions, expires_in_days: 1 });
    // An empty test instance has no unrelated tokens. Seed an explicit out-of-scope one.
    const outside = await json("POST", "/api/tokens", { name: `未授权 ${STAMP}`, conversation_ids: [],
      permissions: EXECUTOR, expires_in_days: 1 });
    const used = await tok("只用过的执行端"); // ordinary requests, never a check-in
    await mcp(used.token, "list_conversations");
    const reader = await tok("只读客户端", ["read", "export"]);
    await mcp(reader.token, "list_conversations");
    const recent = await tok("刚签到的执行端");
    await checkIn(recent.token, 1);
    const old = await tok("早先签到的执行端"); // its check-in is moved 3 days back by the wrapper
    await checkIn(old.token, 2);
    const worker = await tok("执行中的执行端");
    await checkIn(worker.token, 3);
    const wid = (await json("POST", `/api/conversations/${conv.id}/work-items`, { title: `活动任务 ${STAMP}`, instructions: "合成测试任务。", executor_token_id: worker.id })).work_item.work_item_id;
    await mcp(worker.token, "claim_work_item", { work_item_id: wid, idempotency_key: key() });
    const claimer = await tok("只领取过任务的执行端"); // completes a task, never reports executor status
    const cw = (await json("POST", `/api/conversations/${conv.id}/work-items`, { title: `已完成任务 ${STAMP}`, instructions: "合成测试任务。", executor_token_id: claimer.id })).work_item.work_item_id;
    const cr = await mcp(claimer.token, "claim_work_item", { work_item_id: cw, idempotency_key: key() });
    await mcp(claimer.token, "submit_work_result", { run_id: cr.run_id, summary: "合成结果。", idempotency_key: key() });
    const revoked = await tok("已吊销的令牌", ["read", "export"]);
    await json("DELETE", `/api/tokens/${revoked.id}`);
    const expired = await tok("已过期的令牌", ["read", "export"]); // expired by the wrapper
    const steward = await json("GET", "/api/steward");
    const restore = {
      executor_token_id: steward.executor?.token_id ?? null, conversation_ids: steward.conversations.map((c) => c.id), interval_minutes: steward.interval_minutes,
      actions: steward.actions, preferences: steward.preferences, paused: steward.paused,
    };
    // The Steward is held by the old executor and becomes due 22 hours ago (wrapper).
    await json("PUT", "/api/steward", { ...restore, executor_token_id: old.id, conversation_ids: [conv.id], paused: false });
    const ids = { conv: conv.id, outside: outside.id, used: used.id, reader: reader.id, recent: recent.id, old: old.id, worker: worker.id, claimer: claimer.id, revoked: revoked.id, expired: expired.id, oldToken: old.token, assignment: steward.assignment_id, restore };
    fs.writeFileSync(FIX, JSON.stringify(ids));
    console.log("SETUP DONE");
  } else {
    const f = JSON.parse(fs.readFileSync(FIX, "utf8"));
    try {
      // ------------------------------------------------------------ 1. token rows: one fact each
      await page.goto(`${BASE}/#/settings/tokens`);
      const row = (id) => page.locator(`[data-token-id="${id}"]`);
      const act = async (id) => (await row(id).locator(".token-activity").innerText()).trim();
      await row(f.used).waitFor();
      assert((await act(f.used)) === "从未作为执行端轮询", `ordinary use is not a check-in: ${await act(f.used)}`);
      assert(/^(刚刚有请求|最近请求在 \d+ 分钟前)$/.test(await act(f.reader)), `a non-executor shows its last request: ${await act(f.reader)}`);
      assert(/^(刚刚作为执行端轮询|上次作为执行端轮询在 \d+ 分钟前)$/.test(await act(f.recent)), `recent check-in: ${await act(f.recent)}`);
      assert((await act(f.old)) === "上次作为执行端轮询在 3 天前", `old check-in, as a relative time only: ${await act(f.old)}`);
      assert((await act(f.worker)) === "正在执行 1 个任务", `a live attempt: ${await act(f.worker)}`);
      const pageText = await page.locator(".settings-page").innerText();
      assert(!/很久|没有再轮询|未运行|已停用/.test(pageText), "no wording that diagnoses a schedule");
      assert((await act(f.claimer)) === "从未作为执行端轮询", `a past claim does not change the row: ${await act(f.claimer)}`);
      ok("rows: ordinary use → 从未作为执行端轮询; reader → last request; recent and 3-day-old check-ins as relative times; a live task attempt");

      await page.locator(".token-inactive > summary").click();
      assert((await act(f.revoked)) === "已吊销" && (await act(f.expired)) === "已过期", "revoked and expired");
      ok("revoked and expired tokens say so in the fold");

      // ------------------------------------------------------------ 2. compact, keyboard, details on demand
      const rows = page.locator(".token-list > .token-rows > .token-item");
      const heights = await rows.evaluateAll((els) => els.map((e) => e.getBoundingClientRect().height));
      assert(heights.every((h) => h <= 64), `collapsed rows stay compact: ${heights.join(",")}`);
      assert((await page.locator(".token-list .token-detail").count()) === 0, "details closed by default");
      const btn = row(f.used).locator(".token-row");
      await btn.focus();
      await page.keyboard.press("Enter");
      assert((await btn.getAttribute("aria-expanded")) === "true", "Enter opens the row");
      assert(await btn.evaluate((b) => b === document.activeElement), "focus stays on the row");
      await row(f.used).locator(".token-log > summary").click();
      const facts = await row(f.used).locator(".token-log > .token-facts").innerText();
      assert(facts.includes("从未作为执行端轮询") && facts.includes("最近请求"), facts);

      assert((await btn.evaluate((b) => getComputedStyle(b).outlineOffset)) === "-2px", "focus ring drawn inside the clipped list");
      await btn.focus();
      await page.keyboard.press("Space");
      assert((await btn.getAttribute("aria-expanded")) === "false", "Space closes it");
      // A completed task without any executor status report: the claim is its own fact, nothing more.
      await row(f.claimer).locator(".token-row").click();
      await row(f.claimer).locator(".token-log > summary").click();
      const cf = row(f.claimer).locator(".token-log > .token-facts");
      const claimDd = cf.locator("dt", { hasText: "最近一次领取任务" }).locator("xpath=following-sibling::dd[1]");
      assert(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/.test((await claimDd.innerText()).trim()), `claim time: ${await claimDd.innerText()}`);
      const ct = await cf.innerText();
      assert(ct.includes("从未作为执行端轮询") && !/正在|在线|可用|心跳/.test(ct), `check-in stays a separate fact, nothing inferred: ${ct}`);
      const ud = row(f.used).locator(".token-row");
      await ud.click();
      await row(f.used).locator(".token-log > summary").click();
      assert((await row(f.used).locator(".token-log > .token-facts").innerText()).includes("没有领取任务的记录"), "no claim recorded, said as such");
      await ud.click();
      await row(f.claimer).locator(".token-row").click();
      ok("a token that completed a task but never reported status: row still 从未作为执行端轮询; details show 最近一次领取任务 with its time; a token without claims says 没有领取任务的记录");
      ok(`collapsed rows ≤ 64px (${Math.max(...heights)}px tallest); Enter/Space toggle the details, focus stays; details show the exact facts`);
      await shot(page, "activity-1-tokens");

      // ------------------------------------------------------------ 3. Steward: due, no pass
      await page.goto(`${BASE}/#/settings/steward`);
      const state = page.locator(".steward-state");
      await state.waitFor();
      assert((await state.innerText()).includes("整理已到期约 22 小时，等待执行者领取。"), await state.innerText());
      assert((await page.locator(".steward-checkin").innerText()) === "执行端上次签到：3 天前", await page.locator(".steward-checkin").innerText());
      const card = await page.locator(".steward-card").first().innerText();
      assert(!/自动化未运行|没有在轮询|很久/.test(card), `no diagnosis: ${card}`);
      assert((card.match(/已到期/g) ?? []).length === 1, "said once");
      // Settings occupies the whole window. Return to the conversation to see the sidebar.
      await page.goto(`${BASE}/#/c/${f.conv}`);
      const pending = page.locator(".sidebar .account-row .account-sub", { hasText: "管家：有整理待处理" });
      await pending.waitFor();
      ok("due with no pass: 整理已到期约 22 小时，等待执行者领取 once, with 执行端上次签到：3 天前; the account row shows 管家：有整理待处理");
      await shot(page, "activity-2-steward-due");

      // ------------------------------------------------------------ 4. Steward: a pass is running
      await mcp(f.oldToken, "claim_steward_run", { assignment_id: f.assignment, idempotency_key: key() });
      await page.goto(`${BASE}/#/settings/steward`);
      await state.waitFor();
      assert(/正在整理，(刚刚|\d+ 分钟前)开始。/.test(await state.innerText()), await state.innerText());
      assert(!(await page.locator(".steward-card").first().innerText()).includes("已到期"), "running replaces the overdue line");
      await pending.waitFor({ state: "detached" });
      assert((await json("GET", "/api/steward/badge")).pending === false, "no pending entry while running");
      await page.goto(`${BASE}/#/settings/tokens`);
      assert((await act(f.old)) === "正在整理", `the holder's row: ${await act(f.old)}`);
      ok("a running pass: 正在整理 on the 管家 page and the holder's row; no pending entry");

      // ------------------------------------------------------------ 5. disabled and unconfigured
      await json("PUT", "/api/steward", { ...f.restore, executor_token_id: f.old, conversation_ids: [f.conv], paused: true });
      await page.goto(`${BASE}/#/settings/steward`);
      await state.waitFor();
      assert((await state.innerText()).includes("已暂停") && !(await page.locator(".steward-card").first().innerText()).includes("已到期"), "paused: no overdue line");
      assert((await pending.count()) === 0, "paused: no sidebar entry");
      assert((await json("GET", "/api/steward/badge")).pending === false, "paused is never pending");
      await json("PUT", "/api/steward", { ...f.restore, executor_token_id: null, conversation_ids: [], paused: true });
      await page.reload();
      await state.waitFor();
      assert((await state.innerText()).includes("还没有指定执行者") && (await json("GET", "/api/steward/badge")).pending === false, "unconfigured: nothing pending");
      ok("paused or unconfigured: no overdue line, no sidebar entry");

      // ------------------------------------------------------------ 7. the conversation's agent panel
      await page.goto(`${BASE}/#/c/${f.conv}`);
      await page.getByRole("button", { name: "导出 / 智能体" }).click();
      const here = page.locator("section.agents-here");
      await here.locator(".here-summary").waitFor();
      const first = await here.evaluate((el) => !!(el.compareDocumentPosition(document.querySelector("section.handoff")) & Node.DOCUMENT_POSITION_FOLLOWING));
      assert(first, "the agents section comes before granting");
      const sum = await here.locator(".here-summary").innerText();
      assert(/^可访问：\d+ 个单独授权的令牌/.test(sum) && sum.includes(`「只领取过任务的执行端 ${STAMP}」1 次`) && sum.includes(`「执行中的执行端 ${STAMP}」1 次`), `summary says who can reach it and who worked here: ${sum}`);
      const hrow = (id) => here.locator(`.here-row[data-token-id="${id}"]`);
      const hc = await hrow(f.claimer).innerText();
      assert(hc.includes("从未作为执行端轮询") && /在这里领取过 1 次任务，最近一次 \d/.test(hc) && !/正在|在线|可用|心跳/.test(hc), `a past claim is a record, not availability: ${hc}`);
      assert((await hrow(f.worker).innerText()).includes("正在执行 1 个任务"), "a live attempt keeps the token list's wording");
      assert((await hrow(f.used).locator(".here-claims").count()) === 0 && (await hrow(f.used).innerText()).includes("从未作为执行端轮询"), "no claim line without a claim");
      assert((await hrow(f.revoked).count()) === 0 && (await hrow(f.expired).count()) === 0, "revoked and expired tokens are not listed as having access");
      await shot(page, "activity-4-panel");
      // No token can be granted here (as in most real conversations): nothing preselected, no red.
      // One token without access is shown with a reason (since 2026-11-10 write tokens can be granted,
      // so the test copy has no real example; the reason is the one the server gives for missing export).
      let blocked = null;
      await page.route("**/agent-access", async (route) => {
        const r = await route.fetch();
        const j = await r.json();
        for (const t of j.tokens) t.grantable = false;
        blocked = j.tokens.find((t) => t.id === f.outside && t.active && !t.has_access && !t.legacy) ?? null;
        if (blocked) Object.assign(blocked, { issue: "missing_read_export", issue_text: "缺少“读取”或“导出”权限，无法加载会话工作区。（模拟）" });
        await route.fulfill({ response: r, json: j });
      });
      // …and the synthetic reader shown as a legacy token (the test copy has no active legacy token).
      await page.route("**/api/tokens", async (route) => {
        const r = await route.fetch();
        const j = await r.json();
        for (const t of j.items) if (t.id === f.reader) t.all_conversations = true;
        await route.fulfill({ response: r, json: j });
      });
      await page.reload();
      await page.getByRole("button", { name: "导出 / 智能体" }).click();
      const sm = here.locator(".here-legacy > summary");
      assert((await sm.innerText()).trim() === "1 个旧版令牌可访问全部非私密会话" && (await here.locator(".here-summary").innerText()).includes("、1 个旧版令牌"), "legacy tokens folded into one line");
      assert(!(await hrow(f.reader).isVisible()), "the legacy row starts folded");
      await sm.focus();
      await page.keyboard.press("Enter");
      assert(await hrow(f.reader).isVisible(), "Enter opens the legacy list");
      const hand = page.locator("section.handoff");
      await hand.getByText("暂无可新授权的令牌").waitFor();
      assert((await hand.getByLabel("选择令牌").inputValue()) === "" && (await hand.locator(".token-card").count()) === 0, "no non-grantable token preselected");
      assert((await page.locator(".side-panel .error-text").count()) === 0, "no red text when nothing can be granted");
      assert(blocked, "a token without access to show as not grantable");
      await hand.getByLabel("选择令牌").selectOption(blocked.id);
      const pcard = hand.locator(".token-card");
      await pcard.getByText(/^缺少“导出”或“执行 \/ 写入”权限/).waitFor(); // the panel words reasons by code (2026-11-11)
      assert((await pcard.locator(".error-text").count()) === 0 && (await pcard.getByRole("button", { name: "授权给智能体" }).count()) === 0, "a chosen non-grantable token is explained in grey, without a grant button");
      await shot(page, "activity-5-none-grantable");
      await page.unroute("**/agent-access");
      await page.unroute("**/api/tokens");
      ok(`agent panel: who can reach it and who claimed tasks here come first; a past claim is shown as a record; legacy tokens fold into one line that Enter opens; with nothing grantable, nothing is preselected and nothing is red`);

      // ------------------------------------------------------------ 6. phone and reduced motion
      const B = await session({ width: 390, height: 844 }, { isMobile: true, hasTouch: true, reducedMotion: "reduce" });
      await B.page.goto(`${BASE}/#/settings/tokens`);
      await B.page.locator(`[data-token-id="${f.used}"]`).waitFor();
      assert((await overflow(B.page)) <= 1, `phone tokens: no horizontal overflow (${await overflow(B.page)})`);
      const pr = B.page.locator(`[data-token-id="${f.worker}"]`);
      await pr.locator(".token-row").click();
      await pr.getByRole("button", { name: "编辑权限" }).click();
      assert((await overflow(B.page)) <= 1, "phone: editor fits");
      const pad = await pr.locator(".token-detail").evaluate((e) => parseFloat(getComputedStyle(e).paddingLeft));
      assert(pad <= 16, `phone: details use the full width (padding ${pad}px)`);
      const dur = await pr.locator(".token-chevron").evaluate((e) => getComputedStyle(e).transitionDuration);
      assert(parseFloat(dur) < 0.001, `reduced motion: no chevron animation (${dur})`);
      await shot(B.page, "activity-3-phone");
      await B.page.goto(`${BASE}/#/settings/steward`);
      await B.page.locator(".steward-state").waitFor();
      assert((await overflow(B.page)) <= 1, "phone steward: no overflow");
      await B.page.goto(`${BASE}/#/c/${f.conv}`);
      await B.page.getByRole("button", { name: "会话操作" }).click();
      await B.page.getByRole("menuitem", { name: "导出 / 智能体" }).click();
      await B.page.locator("section.agents-here .here-summary").waitFor();
      assert((await overflow(B.page)) <= 1, `phone agent panel: no overflow (${await overflow(B.page)})`);
      await shot(B.page, "activity-6-phone-panel");
      ok("390px: tokens, an open editor, the 管家 page and the agent panel fit; reduced motion stops the chevron transition");
      await B.ctx.close();
    } finally {
      await json("PUT", "/api/steward", f.restore).catch((e) => console.log("restore steward failed:", e.message));
      for (const id of [f.outside, f.used, f.reader, f.recent, f.old, f.worker, f.claimer, f.expired]) await json("DELETE", `/api/tokens/${id}`).catch(() => {});
      await json("DELETE", `/api/conversations/${f.conv}`).catch(() => {});
      fs.rmSync(FIX, { force: true });
      console.log("cleanup done");
    }
    console.log(`ALL ${step} CHECKS PASSED`);
  }
} finally {
  await browser.close();
}
