// Direct organizing, executor capacity and forwarding in the web app (desktop and phone). Synthetic data;
// creates and removes its own conversations and temporary tokens; never touches the Steward assignment.
//   BASE_URL=... ADMIN_PASSWORD=... [SHOTS_DIR=...] node continuity-ui-e2e.mjs
import { chromium } from "playwright";
import crypto from "node:crypto";

/** Token rows open on click; details and editors live inside. */
async function openRow(row) {
  const b = row.locator(".token-row");
  if ((await b.getAttribute("aria-expanded")) !== "true") await b.click();
}


const BASE = process.env.BASE_URL ?? "http://127.0.0.1:8080";
const PASSWORD = process.env.ADMIN_PASSWORD;
const SHOTS = process.env.SHOTS_DIR;
const STAMP = "C" + crypto.randomBytes(3).toString("hex").toUpperCase();
let step = 0;
const ok = (msg) => console.log(`✓ ${++step}. ${msg}`);
function assert(c, msg) {
  if (!c) throw new Error(`ASSERTION FAILED: ${msg}`);
}
const shot = async (p, name) => SHOTS && p.screenshot({ path: `${SHOTS}/${name}.png` });
const key = () => "k-" + crypto.randomBytes(8).toString("hex");
let rpc = 0;
async function mcp(token, name, args) {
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
  await page.locator('input[autocomplete="username"]').fill(process.env.ADMIN_USERNAME ?? "admin");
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

const cleanup = { convs: [], tokens: [] };
const A = await session({ width: 1440, height: 900 });
try {
  const { page, json } = A;
  const token = async (name, ids, permissions) => {
    const t = await json("POST", "/api/tokens", { name: `${name} ${STAMP} (temporary)`, conversation_ids: ids, permissions, expires_in_days: 1 });
    cleanup.tokens.push(t.id);
    return t;
  };

  // ------------------------------------------------------------ 1. archive five recent conversations at once
  const five = [];
  for (let i = 1; i <= 5; i++) {
    const c = await json("POST", "/api/conversations", { title: `近期 ${i} ${STAMP}` });
    cleanup.convs.push(c.id);
    await json("POST", `/api/conversations/${c.id}/messages`, { text: "今天的笔记" });
    five.push(c);
  }
  const org = await token("整理", five.map((c) => c.id), ["read", "organize"]);
  const out = await mcp(org.token, "organize_conversations", {
    items: five.map((c) => ({ conversation_id: c.id, action: "archive" })),
    request: "把这五个会话归档", source: "e2e", idempotency_key: key(),
  });
  assert(out.status === "done" && out.summary === "Archived 5 conversations. Their files are still available.", JSON.stringify(out));
  const listed = (await json("GET", "/api/conversations?limit=200")).items.map((c) => c.id);
  assert(five.every((c) => !listed.includes(c.id)), "archived conversations leave the default list");
  ok("an agent with 整理会话 archives five fresh conversations at once (no maintenance pass, no cooling period)");

  await page.goto(`${BASE}/#/settings/steward`);
  const req = page.locator(".steward-run", { hasText: "已归档 5 个会话，文件仍可使用。" }).first();
  await req.waitFor();
  assert((await req.innerText()).includes(`整理 ${STAMP}`), "the request names the agent that acted");
  await req.locator("summary", { hasText: "详情" }).click();
  await req.locator(".steward-op", { hasText: five[0].title }).getByRole("button", { name: "撤销" }).first().click();
  await page.waitForFunction(async ([base, id]) => {
    const r = await fetch(`${base}/api/conversations/${id}`);
    return r.ok && !(await r.json()).archived;
  }, [BASE, five[0].id]);
  await shot(page, "continuity-1-requests");
  ok("管家 → 直接请求 shows the plain sentence and who acted; 撤销 restores a conversation");

  await page.goto(`${BASE}/#/settings/tokens`);
  await openRow(page.locator(`[data-token-id="${org.id}"]`));
  await page.locator(`[data-token-id="${org.id}"]`).getByText("整理会话").first().waitFor();
  ok("the token settings offer 整理会话");

  // ------------------------------------------------------------ 2. a lightweight executor declines heavy work
  const conv = await json("POST", "/api/conversations", { title: `动画 ${STAMP}` });
  cleanup.convs.push(conv.id);
  const ex = await token("小机执行端", [], ["read", "append_messages", "upload_attachments", "execute_work"]);
  await mcp(ex.token, "report_executor_status", {
    status: {
      convault_executor_status: 1, host_id: crypto.randomBytes(16).toString("hex"), host_label: `tiny-${STAMP}`, runtime: "e2e",
      capabilities: ["text", "python"], max_concurrent: 1, host_max_concurrent: 1,
      measurements: { cpu_count: 1, memory_limit_bytes: 1024 ** 3, usable_memory_bytes: 700 * 1024 ** 2, cgroup: "v2", unavailable: [] },
      workload: { running_jobs: 0, slots: 1 },
    },
  });
  const w = await json("POST", `/api/conversations/${conv.id}/work-items`, { title: "渲染动画", instructions: "把分镜渲染成 1080p 视频。", executor_token_id: ex.id });
  const wid = w.work_item.work_item_id;
  const a = await mcp(ex.token, "assess_work_item", { work_item_id: wid });
  assert(a.fits && a.capacity_problem === null, "assess before claiming");
  await mcp(ex.token, "decline_work_item", { work_item_id: wid, reason: "需要 ffmpeg 和约 2 GB 内存，这台机器只有 1 GB。", needs: { capabilities: ["video"], memory_mb: 2048 }, idempotency_key: key() });
  assert((await mcp(ex.token, "list_my_work", {})).count === 0, "not offered again");
  await page.goto(`${BASE}/#/c/${conv.id}/w/${wid}`);
  await page.locator('.work-panel .progress-trigger').click();
  const next = page.locator(".work-panel .work-next");
  await next.waitFor();
  const line = await next.innerText();
  assert(line.includes("等待具备视频处理能力的执行者") && line.includes("没有这项能力"), line);
  assert(await page.locator(".progress-trigger .task-progress.pending[data-stage='1']").count() === 1, "still pending, not running");
  await shot(page, "continuity-2-waiting");
  await page.goto(`${BASE}/#/settings/tokens`);
  await openRow(page.locator(`[data-token-id="${ex.id}"]`));
  await page.getByText(`主机 tiny-${STAMP}`).waitFor();
  ok("a 1-core executor declines video work: the task waits with a plain reason; the token shows what its machine reported");

  // ------------------------------------------------------------ 3. forward selected messages to another conversation
  const src = await json("POST", "/api/conversations", { title: `讨论 ${STAMP}` });
  const dst = await json("POST", "/api/conversations", { title: `项目 ${STAMP}` });
  cleanup.convs.push(src.id, dst.id);
  await json("POST", `/api/conversations/${src.id}/messages`, { text: "别转发这条" });
  const m2 = await json("POST", `/api/conversations/${src.id}/messages`, { text: "封面用蓝色" });
  const m3 = await json("POST", `/api/conversations/${src.id}/messages`, { text: "标题放左上角" });
  const reader = await token("项目读者", [dst.id], ["read"]);
  await page.goto(`${BASE}/#/c/${src.id}`);
  await page.locator(`#msg-${m2.seq}`).waitFor();
  await page.locator(`#msg-${m2.seq}`).hover();
  await page.locator(`#msg-${m2.seq}`).getByRole("button", { name: `消息 #${m2.seq} 的更多操作` }).click();
  await page.getByRole("menuitem", { name: "多选消息…" }).click();
  await page.locator(`#msg-${m3.seq}`).click();
  await page.locator(".select-bar", { hasText: "已选 2 条" }).waitFor();
  await page.locator(".select-bar").getByRole("button", { name: "转发…" }).click();
  const dlg = page.locator(".forward-dialog");
  await dlg.getByLabel("转发到").selectOption(dst.id);
  // Lists every agent that can read the destination (on a real deployment also all-conversation tokens).
  await dlg.locator(".muted", { hasText: "目标会话也能被这些智能体读取：" }).filter({ hasText: `项目读者 ${STAMP} (temporary)` }).waitFor();
  assert((await dlg.innerText()).includes("只共享所选的 2 条消息"), "the share is explicit");
  await shot(page, "continuity-3-forward-dialog");
  await dlg.getByRole("button", { name: "转发", exact: true }).click();
  await page.getByText("已转发 2 条消息").waitFor();
  await page.goto(`${BASE}/#/c/${dst.id}`);
  const card = page.locator(".forward-card");
  await card.waitFor();
  await card.locator(".forward-head").click();
  const ct = await card.innerText();
  assert(ct.includes("对话记录 · 2 条") && ct.includes("封面用蓝色") && ct.includes("标题放左上角") && !ct.includes("别转发这条"), ct);
  await shot(page, "continuity-4-card");
  const seen = (await mcp(reader.token, "get_messages", { conversation_id: dst.id })).items[0];
  assert(seen.forward && !seen.forward.source_conversation_id && !JSON.stringify(seen).includes("别转发这条"), "the agent sees only the selection");
  ok("two selected messages are forwarded as one card; the destination's agent sees only them, labelled as reference");

  // ------------------------------------------------------------ phone
  const B = await session({ width: 390, height: 844 });
  await B.page.goto(`${BASE}/#/c/${dst.id}`);
  await B.page.locator(".forward-card").waitFor();
  await B.page.locator(".forward-card .forward-head").click();
  const overflow = await B.page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  assert(overflow <= 1, `no horizontal scroll on a phone (${overflow})`);
  await shot(B.page, "continuity-5-phone");
  await B.context.close();
  ok("the card fits a phone");
  console.log(`ALL ${step} CHECKS PASSED`);
} finally {
  for (const id of cleanup.convs) await A.json("DELETE", `/api/conversations/${id}`).catch(() => {});
  for (const id of cleanup.tokens) await A.json("DELETE", `/api/tokens/${id}`).catch(() => {});
  console.log(`cleanup: deleted ${cleanup.convs.length} test conversation(s), revoked ${cleanup.tokens.length} temporary token(s)`);
  await browser.close();
}
