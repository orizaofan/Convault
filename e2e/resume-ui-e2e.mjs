// Continuing work from the web app: the 任务 tab groups tasks by what the user can do next; a question is
// answered and the executor receives it; a result arriving while away is new until opened, then not new
// in another browser session either; a delivered round with an addition stays actionable; continuing
// keeps the executor and the files; switching executor interrupts openly and the new one gets the
// requirements and the latest result; waiting tasks show the real reason; a refresh on return keeps the
// draft and the reading position. Optionally (STEWARD_CHECK=1, isolated copy only): a configured Steward
// whose executor never polls says so.
// Executors here are scripts calling the MCP tools (protocol), not models. Synthetic data; cleans up.
//   BASE_URL=... ADMIN_PASSWORD=... [ADMIN_USERNAME=admin] [SHOTS_DIR=...] [STEWARD_CHECK=1] node resume-ui-e2e.mjs
import { chromium } from "playwright";
import crypto from "node:crypto";

const BASE = process.env.BASE_URL ?? "http://127.0.0.1:8080";
const PASSWORD = process.env.ADMIN_PASSWORD;
const SHOTS = process.env.SHOTS_DIR;
const STAMP = "R" + crypto.randomBytes(3).toString("hex").toUpperCase();
let step = 0;
const ok = (msg) => console.log(`✓ ${++step}. ${msg}`);
function assert(c, msg) {
  if (!c) throw new Error(`ASSERTION FAILED: ${msg}`);
}
const shot = async (p, name) => SHOTS && p.screenshot({ path: `${SHOTS}/${name}.png` });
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

const browser = await chromium.launch();
async function session(viewport) {
  const context = await browser.newContext({ viewport, locale: "zh-CN", isMobile: viewport.width < 500, hasTouch: viewport.width < 500 });
  const page = await context.newPage();
  page.on("pageerror", (e) => {
    throw new Error("page error: " + e.message);
  });
  await page.goto(BASE);
  await page.getByLabel("用户名").fill(process.env.ADMIN_USERNAME ?? "admin");
  await page.getByLabel("密码").fill(PASSWORD);
  await page.getByRole("button", { name: "登录" }).click();
  await page.locator(".sidebar").waitFor();
  const csrf = async () => (await context.cookies(BASE)).find((x) => x.name === "__Host-cv_csrf" || x.name === "cv_csrf")?.value ?? "";
  const json = async (method, path, data) => {
    const r = await page.request.fetch(`${BASE}${path}`, { method, data, headers: { "X-CSRF-Token": await csrf() } });
    if (!r.ok()) throw new Error(`${method} ${path}: ${r.status()} ${await r.text()}`);
    return r.json();
  };
  return { context, page, json };
}
// The 任务 tab, and the row of one task inside a named section.
async function tasksTab(page) {
  await page.locator(".sidebar .seg button, .sidebar button", { hasText: /^任务/ }).first().click();
  await page.locator(".work-list").waitFor();
}
const row = (page, section, title) => page.locator(`.work-section[aria-label="${section}"] .work-item-row`, { hasText: title });

const EXECUTOR = ["read", "append_messages", "upload_attachments", "execute_work"];
const cleanup = { convs: [], tokens: [] };
const A = await session({ width: 1360, height: 860 });
let restoreSteward = null;
try {
  const { page, json } = A;
  const token = async (name) => {
    const t = await json("POST", "/api/tokens", { name: `${name} ${STAMP} (temporary)`, conversation_ids: [], permissions: EXECUTOR, expires_in_days: 1 });
    cleanup.tokens.push(t.id);
    return t;
  };
  const conv = await json("POST", "/api/conversations", { title: `季度材料 ${STAMP}` });
  cleanup.convs.push(conv.id);
  const att = await json("POST", `/api/conversations/${conv.id}/uploads?filename=figures.csv`, Buffer.from("q,amount\nQ3,1200\n"));
  const note = await json("POST", `/api/conversations/${conv.id}/messages`, { text: `三季度数据 ${STAMP}`, attachment_ids: [att.id] });
  const codex = await token("Codex");
  const claude = await token("Claude");
  const task = async (title, ex) =>
    (await json("POST", `/api/conversations/${conv.id}/work-items`, { title: `${title} ${STAMP}`, instructions: `${title}：按资料完成。`, material_ids: [note.id], executor_token_id: ex?.id ?? null })).work_item.work_item_id;

  // ------------------------------------------------------------ 1. a question: find it, answer, the executor gets it
  const wid = await task("季度摘要", codex);
  const c1 = await mcp(codex.token, "claim_work_item", { work_item_id: wid, idempotency_key: key() });
  await mcp(codex.token, "request_user_input", { run_id: c1.run_id, question: "摘要用中文还是英文？", idempotency_key: key() });
  await page.goto(`${BASE}/#/`);
  await tasksTab(page);
  const q = row(page, "需要你回答", `季度摘要 ${STAMP}`);
  await q.waitFor();
  const qt = await q.innerText();
  assert(qt.includes("等你回答") && qt.includes("摘要用中文还是英文？") && await q.locator("..").getByRole("button", { name: "回答", exact: true }).isVisible(), qt);
  assert((await page.locator(".sidebar button", { hasText: /^任务/ }).first().innerText()).match(/任务\s*\d+/), "the tab shows a quiet count");
  await shot(page, "resume-1-needs-you");
  await q.click();
  const panel = page.locator(".work-panel");
  // 2026-11-14: questions are answered in the conversation's composer, bound to the question.
  await panel.getByRole("button", { name: "在对话中回答" }).click();
  await page.locator(".reply-bar").waitFor();
  await page.getByLabel("消息内容", { exact: true }).fill("中文");
  await page.getByRole("button", { name: "发送回答" }).click();
  await page.locator(".reply-bar").waitFor({ state: "detached" });
  const c2 = await mcp(codex.token, "claim_work_item", { work_item_id: wid, idempotency_key: key() });
  assert(c2.context.instructions.some((i) => i.kind === "answer" && i.text === "中文"), "the executor obtains the answer");
  ok("需要你回答 lists the question with 回答; the reply reaches the executor's next claim");

  // A second question is answered on the phone while the desktop loses connectivity.
  await mcp(codex.token, "request_user_input", { run_id: c2.run_id, question: "需要几段？", idempotency_key: key() });
  await tasksTab(page);
  await q.filter({ hasText: "需要几段？" }).waitFor({ timeout: 9000 });
  const desktopDraft = "这段只留在电脑上 " + STAMP;
  const desktopInput = page.getByLabel("消息内容", { exact: true });
  await desktopInput.fill(desktopDraft);
  await A.context.setOffline(true);
  const phone = await session({ width: 390, height: 844 });
  try {
    await tasksTab(phone.page);
    const question = row(phone.page, "需要你回答", `季度摘要 ${STAMP}`);
    await question.locator("..").getByRole("button", { name: "回答", exact: true }).click();
    await phone.page.locator(".reply-bar").waitFor();
    const mobileInput = phone.page.getByLabel("消息内容", { exact: true });
    assert(await mobileInput.inputValue() === "", "the desktop draft is private");
    await mobileInput.fill("三段");
    await phone.page.getByRole("button", { name: "发送回答" }).click();
    await phone.page.locator(".reply-bar").waitFor({ state: "detached" });
  } finally {
    await A.context.setOffline(false);
    await phone.context.close();
  }
  await q.waitFor({ state: "detached", timeout: 6000 });
  assert(await desktopInput.inputValue() === desktopDraft, "reconnecting must keep the local draft");
  await desktopInput.fill("");
  const resumed = await mcp(codex.token, "claim_work_item", { work_item_id: wid, idempotency_key: key() });
  assert(resumed.context.instructions.some(i => i.kind === "answer" && i.text === "三段"), "mobile answer received");
  ok("mobile reply removes desktop question on reconnect and preserves the private draft");

  // ------------------------------------------------------------ 2. a result while away: new until opened, on every device
  await page.goto(`${BASE}/#/settings/tokens`);
  await mcp(codex.token, "submit_work_result", { run_id: resumed.run_id, summary: "中文摘要写好了，共三段。", idempotency_key: key() });
  const B = await session({ width: 390, height: 844 });
  await B.page.goto(`${BASE}/#/`);
  await tasksTab(B.page);
  const nb = row(B.page, "新结果", `季度摘要 ${STAMP}`);
  await nb.waitFor();
  assert((await nb.innerText()).includes("第 1 轮") && (await nb.innerText()).includes("中文摘要写好了"), await nb.innerText());
  await page.goto(`${BASE}/#/`);
  await tasksTab(page);
  await row(page, "新结果", `季度摘要 ${STAMP}`).click();
  const latest = panel.locator('section[aria-label="最新结果"]');
  await latest.waitFor();
  assert((await latest.innerText()).includes("新"), "marked new while it is being shown");
  // Once opened it reads 已交付 (the executor delivered), never accepted or done.
  await panel.locator(".work-title-row .work-status", { hasText: "已交付" }).waitFor();
  assert(!/已验收|已完成/.test(await panel.innerText()), "delivered, not accepted");
  await shot(page, "resume-2-result");
  await B.page.reload();
  await tasksTab(B.page);
  await row(B.page, "最近", `季度摘要 ${STAMP}`).waitFor();
  assert((await row(B.page, "新结果", `季度摘要 ${STAMP}`).count()) === 0, "not new on the other device");
  // A mobile viewport grows to fit wide content, so compare with the device width itself.
  const wide = await B.page.evaluate(() => Math.max(document.documentElement.scrollWidth, document.querySelector(".sidebar").getBoundingClientRect().width) - 390);
  assert(wide <= 1, `phone: the list fits the screen (${wide}px wider)`);
  await shot(B.page, "resume-3-phone");
  ok("a result that arrived while away is 新结果 on a phone; opened on the desktop it is no longer new there either (已交付, not accepted)");

  // ------------------------------------------------------------ 3. an addition after delivery stays actionable
  // An addition recorded after the round was delivered (as an intake bot such as Grok does), not continued yet.
  await json("POST", `/api/work-items/${wid}/inputs`, { kind: "follow_up", text: "再加一张趋势图" });
  await page.goto(`${BASE}/#/`);
  await tasksTab(page);
  const add = row(page, "补充待处理", `季度摘要 ${STAMP}`);
  await add.waitFor();
  assert((await add.innerText()).includes("再加一张趋势图") && (await add.innerText()).includes("处理补充"), await add.innerText());
  ok("a delivered round with a later addition is listed under 补充待处理 with 处理补充");

  // ------------------------------------------------------------ 4. continue with the same executor, no files picked again
  await add.click();
  await panel.getByRole("button", { name: "继续处理补充" }).click();
  await panel.locator(".work-status", { hasText: /待领取|执行端未连接|排队中/ }).first().waitFor();
  const c3 = await mcp(codex.token, "claim_work_item", { work_item_id: wid, idempotency_key: key() });
  assert(c3.context.materials.some((m) => m.id === note.id) && c3.context.latest_result.round === 1, "same files by reference, latest result round 1");
  assert(c3.context.instructions.at(-1).text === "再加一张趋势图", "the addition is the newest requirement");
  ok("继续处理补充 keeps 「Codex」 and the original files; the executor resumes from round 1");

  // ------------------------------------------------------------ 5. deliberately switch executor while it runs
  await page.reload();
  await panel.getByRole("button", { name: "任务操作" }).click();
  await page.getByRole("menuitem", { name: "更换执行者" }).click();
  const sw = panel.locator(".work-switch");
  await sw.locator(".agent-option", { hasText: claude.name }).click();
  const force = sw.getByRole("button", { name: "立即强制改派", exact: true });
  assert(await force.isDisabled(), "switching to an executor without access requires a grant");
  await sw.getByRole("checkbox", { name: "授权所选执行者访问整个会话及附件" }).check();
  await force.click();
  const dlg = page.locator(".dialog[role=alertdialog]");
  await dlg.waitFor();
  assert((await dlg.innerText()).includes("会立即结束"), "the interruption is stated before it happens");
  await shot(page, "resume-4-switch");
  await dlg.locator(".dialog-confirm").click();
  await panel.locator(".work-detail .agent-name", { hasText: `Claude ${STAMP}` }).first().waitFor();
  const late = await mcp(codex.token, "report_work_progress", { run_id: c3.run_id, note: "还在做" }).catch((e) => ({ error: String(e) }));
  assert(JSON.stringify(late).includes("no longer current"), "the old attempt can no longer write");
  const c4 = await mcp(claude.token, "claim_work_item", { work_item_id: wid, idempotency_key: key() });
  assert(c4.context.latest_result.text === "中文摘要写好了，共三段。" && c4.context.instructions.some((i) => i.text === "再加一张趋势图"), "the new executor has the requirements and the latest result");
  ok("改派 says the current attempt ends, then 「Claude」 claims with the requirements and the latest result; one owner");

  // ------------------------------------------------------------ 6. waiting tasks name their reason
  const silent = await token("未连接的执行端");
  const w2 = await task("等待执行端", silent);
  const w3 = await task("排队任务", claude); // Claude is busy with the switched task (limit 1)
  await page.goto(`${BASE}/#/`);
  await tasksTab(page);
  const r2 = row(page, "进行中与等待", `等待执行端 ${STAMP}`);
  const r3 = row(page, "进行中与等待", `排队任务 ${STAMP}`);
  await r2.waitFor();
  assert((await r2.innerText()).includes("执行端未连接") && (await r2.getAttribute("title")).includes("从未作为执行端轮询"), await r2.innerText());
  assert((await r3.innerText()).includes("排队中") && (await r3.getAttribute("title")).includes("正在处理别的任务"), await r3.innerText());
  await r2.click();
  // The ring reveals the waiting reason. The setup guide opens separately.
  await panel.locator(".progress-trigger").click();
  await panel.locator(".work-next", { hasText: `等待 未连接的执行端 ${STAMP} (temporary) 连接，连接后开始处理。` }).waitFor();
  assert((await panel.locator(".runner-setup").count()) === 0, "opening the task shows no tutorial");
  assert(!(await panel.innerText()).includes("从未作为执行端轮询"), "availability said once, not in the subtitle too");
  await panel.getByRole("button", { name: "更换执行者" }).waitFor();
  await shot(page, "resume-5-waiting");
  await panel.getByRole("button", { name: "连接帮助" }).click();
  const guideButton = panel.getByRole("button", { name: "查看执行端定时运行配置指南 ↗" });
  await guideButton.click();
  const guide = page.getByRole("dialog", { name: "使用帮助" }).getByRole("region", { name: "执行端定时运行与资源限制" });
  await guide.getByRole("heading", { name: "一次性配置步骤" }).waitFor();
  await guide.locator("pre code").filter({ hasText: "convault-executor-setup.sh plan" }).waitFor();
  await page.keyboard.press("Escape");
  await guide.waitFor({ state: "detached" });
  assert(await guideButton.evaluate(el => document.activeElement === el), "closing the guide returns to the task setup link");
  assert(!/启动|开始运行/.test(await panel.locator("button").allInnerTexts().then((t) => t.join(" "))), "no remote start offered");
  await panel.getByRole("button", { name: "‹ 返回任务" }).click();
  await panel.locator(".work-title-row").waitFor();
  // Being used is not polling: a call such as a chat client makes changes the wording, not the state.
  await mcp(silent.token, "list_my_work");
  await page.reload();
  await panel.locator(".progress-trigger").click();
  await panel.locator(".work-next", { hasText: "最近连接过，暂无近期执行状态" }).waitFor();
  assert((await panel.locator(".work-title-row .work-status").innerText()) === "已连接 · 待领取", "connected without executor status");
  ok("waiting tasks distinguish a missing connection from a missing executor report with setup steps, and 排队中 when busy");
  void w2, void w3;

  // ------------------------------------------------------------ 7. a refresh on return keeps the draft and the reading position
  const long = await json("POST", "/api/conversations", { title: `长对话 ${STAMP}` });
  cleanup.convs.push(long.id);
  const ms = [];
  for (let i = 1; i <= 60; i++) ms.push(await json("POST", `/api/conversations/${long.id}/messages`, { text: `第 ${i} 段：${"内容 ".repeat(30)}` }));
  await page.goto(`${BASE}/#/c/${long.id}`);
  const target = page.locator(`#msg-${ms[24].seq}`);
  await target.waitFor();
  await target.scrollIntoViewIfNeeded();
  await page.locator(".composer textarea").fill(`没发出的草稿 ${STAMP}`);
  await page.waitForTimeout(500);
  const before = await target.evaluate((el) => el.getBoundingClientRect().top);
  await json("POST", `/api/conversations/${long.id}/messages`, { text: "另一台设备上新加的消息" });
  await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
  await page.waitForTimeout(2500);
  const after = await target.evaluate((el) => el.getBoundingClientRect().top);
  assert(Math.abs(after - before) <= 2, `reading position kept (${before} → ${after})`);
  assert((await page.locator(".composer textarea").inputValue()) === `没发出的草稿 ${STAMP}`, "draft kept");
  // And in a task: a refresh replaces the overview only.
  await page.goto(`${BASE}/#/c/${conv.id}/w/${wid}`);
  await panel.getByRole("button", { name: "补充要求" }).click();
  await panel.getByLabel(/补充说明|后续要求|回答执行者/).fill(`任务里的草稿 ${STAMP}`);
  await mcp(claude.token, "report_work_progress", { run_id: c4.run_id, note: "趋势图画了一半" });
  await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
  await page.waitForTimeout(1500);
  assert((await panel.getByLabel(/补充说明|后续要求|回答执行者/).inputValue()) === `任务里的草稿 ${STAMP}`, "task draft kept");
  // Back to the task list and in again: the draft is still there, open.
  await panel.getByRole("button", { name: "返回任务列表" }).click();
  await panel.locator(".work-row").first().waitFor();
  await panel.locator(".work-row", { hasText: `季度摘要 ${STAMP}` }).click();
  assert((await panel.getByLabel(/补充说明|后续要求|回答执行者/).inputValue()) === `任务里的草稿 ${STAMP}`, "task draft kept across panel navigation");
  ok("returning to the page refreshes the conversation and the task without moving the passage or touching drafts");

  // ------------------------------------------------------------ 8. a configured Steward with no polling executor (isolated copy only)
  if (process.env.STEWARD_CHECK === "1") {
    const cur = await json("GET", "/api/steward");
    restoreSteward = {
      executor_token_id: cur.executor?.token_id ?? null, conversation_ids: cur.conversations.map((c) => c.id), all_but_private: cur.all_but_private, interval_minutes: cur.interval_minutes,
      actions: cur.actions, preferences: cur.preferences, paused: cur.paused,
    };
    const st = await token("管家执行端");
    await json("PUT", "/api/steward", { ...restoreSteward, executor_token_id: st.id, conversation_ids: [conv.id], all_but_private: false, paused: false });
    await json("POST", "/api/steward/run-now");
    await page.goto(`${BASE}/#/settings/steward`);
    const state = page.locator(".steward-state");
    await state.waitFor();
    const t = await state.innerText();
    assert(t.includes("待处理") && /整理已到期(约 \d+ (小时|天)|\d+ 分钟)?，等待执行者领取。/.test(t), t);
    assert((await page.locator(".steward-checkin").innerText()) === "尚未收到执行端签到", "no check-in recorded, said as such");
    assert(!/没有在轮询|未运行|很久/.test(await page.locator(".steward-card").first().innerText()), "no diagnosis of the external schedule");
    const identity = page.locator(".steward-identity");
    await identity.getByText("管家", { exact: true }).waitFor();
    const holder = identity.locator(".steward-holder");
    assert((await holder.locator(".agent-name").innerText()) === st.name, "the configured token is shown as the current Steward");
    assert((await holder.locator(".agent-sub").innerText()).includes("执行"), "the holder's executor role is shown");
    await page.locator(".steward-details > summary").click(); // exact times and setup steps on request
    assert((await page.locator(".steward-checks").innerText()).includes("尚未收到"), "details: no check-in");
    await page.locator(".steward-details .runner-setup").waitFor();
    await shot(page, "resume-6-steward");
    const s2 = await json("GET", "/api/steward");
    assert(s2.due && !s2.active_run, "it stays due; nothing runs");
    ok("a configured, due Steward with no executor check-in says 整理已到期，等待执行者领取 and 尚未收到执行端签到, shows who holds the role, setup folded");
  }
  console.log(`ALL ${step} CHECKS PASSED`);
} finally {
  if (restoreSteward) await A.json("PUT", "/api/steward", restoreSteward).catch((e) => console.log("steward restore failed: " + e));
  for (const id of cleanup.convs) await A.json("DELETE", `/api/conversations/${id}`).catch(() => {});
  for (const id of cleanup.tokens) await A.json("DELETE", `/api/tokens/${id}`).catch(() => {});
  console.log(`cleanup: deleted ${cleanup.convs.length} test conversation(s), revoked ${cleanup.tokens.length} temporary token(s)`);
  await browser.close();
}
