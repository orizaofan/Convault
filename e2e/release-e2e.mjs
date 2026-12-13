// Web flows of the scoped-token / file-drawer / context release, using only data it creates.
//   BASE_URL=http://127.0.0.1:18799 ADMIN_PASSWORD=... node release-e2e.mjs
// Run inside mcr.microsoft.com/playwright:v1.62.1-noble (see README). Cleans up after itself:
// its conversations are deleted and its tokens revoked, also when a check fails.
import { appDialog, conversationAction } from "./ui-helpers.mjs";
import { chromium } from "playwright";
import crypto from "node:crypto";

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
const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAKAAAABkCAIAAACO1KzYAAABIklEQVR4nO3TwQmDABBFwRjSj/ZkAYKFpIP0lAqsxQ48JIrwmLkvfHjsMC7bg67n3QO4lsBxAscJHCdwnMBxAscJHCdwnMBxAscJHCdwnMBxAscJHCdwnMBxAscJHLcDgscGwSQPFLcAAAAASUVORK5CYII=",
  "base64",
);

const browser = await chromium.launch();
const context = await browser.newContext({ viewport: { width: 1400, height: 900 }, locale: "zh-CN" });
await context.grantPermissions(["clipboard-read", "clipboard-write"], { origin: BASE });
const page = await context.newPage();
page.on("pageerror", (e) => console.error("page error:", e.message));
let answer = "accept";
page.on("dialog", (d) => (d.type() === "confirm" && answer === "accept" ? d.accept() : d.dismiss()));

const created = { convs: [], tokens: [] };
async function csrf() {
  const c = (await context.cookies(BASE)).find((x) => x.name === "__Host-cv_csrf" || x.name === "cv_csrf");
  return c ? c.value : "";
}
async function call(method, path, data, headers = {}) {
  const r = await page.request.fetch(`${BASE}${path}`, { method, data, headers: { "X-CSRF-Token": await csrf(), ...headers } });
  return { status: r.status(), json: r.headers()["content-type"]?.includes("json") ? await r.json() : null, body: await r.body() };
}
async function asToken(token, path) {
  const r = await page.request.fetch(`${BASE}${path}`, { headers: { Authorization: `Bearer ${token}` } });
  return { status: r.status(), json: r.status() === 200 ? await r.json() : null };
}
async function upload(convId, name, buf, mime = "application/octet-stream") {
  const r = await page.request.fetch(`${BASE}/api/conversations/${convId}/uploads?filename=${encodeURIComponent(name)}`, {
    method: "POST",
    data: buf,
    headers: { "Content-Type": mime, "X-CSRF-Token": await csrf() },
  });
  assert(r.status() === 201, `upload ${name}: ${r.status()}`);
  return r.json();
}
async function send(convId, text, ids = []) {
  const r = await call("POST", `/api/conversations/${convId}/messages`, { text, attachment_ids: ids });
  assert(r.status === 201, `send: ${r.status}`);
  return r.json;
}

try {
  await page.goto(BASE);
  await page.locator('input[autocomplete="username"]').fill(process.env.ADMIN_USERNAME ?? "admin");
  await page.getByLabel("密码").fill(PASSWORD);
  await page.getByRole("button", { name: "登录" }).click();
  await page.locator(".sidebar").waitFor();
  const stamp = new Date().toISOString().slice(5, 19);

  // ---------------------------------------------------------------- fixtures
  const A = (await call("POST", "/api/conversations", { title: `发布测试-甲 ${stamp}` })).json;
  const B = (await call("POST", "/api/conversations", { title: `发布测试-乙（保密） ${stamp}` })).json;
  created.convs.push(A.id, B.id);
  const first = [
    await upload(A.id, "报告.txt", Buffer.from("第一版\n"), "text/plain"),
    await upload(A.id, "报告.txt", Buffer.from("第二版\n"), "text/plain"),
    await upload(A.id, "截图.png", png, "image/png"),
    await upload(A.id, "数据.xyz-unknown", crypto.randomBytes(300)),
  ];
  const m1 = await send(A.id, "最早的一条：原始资料", first.map((a) => a.id));
  const bulk = [];
  for (let i = 0; i < 30; i++) bulk.push(await upload(A.id, `批量-${String(i).padStart(2, "0")}.bin`, crypto.randomBytes(64)));
  await send(A.id, "批量文件", bulk.map((a) => a.id));
  for (let i = 0; i < 60; i++) await send(A.id, `填充消息 ${i}`);
  await send(B.id, "乙会话的内容");
  ok(`fixtures: “${A.title}” with 34 files (two named 报告.txt) and 62 messages; “${B.title}”`);

  // ------------------------------------------------------------ file drawer
  await page.goto(`${BASE}/#/c/${A.id}`);
  await page.locator(".conv-header h2", { hasText: A.title }).waitFor();
  assert((await page.locator("#msg-1").count()) === 0, "message #1 is not loaded initially");
  await page.getByRole("button", { name: "文件", exact: true }).click();
  const drawer = page.locator(".file-drawer");
  await drawer.getByText("共 34 个文件").waitFor();
  assert((await drawer.locator(".file-row").count()) === 30, "first page has 30 rows");
  await drawer.getByRole("button", { name: "加载更多" }).click();
  await page.waitForFunction(() => document.querySelectorAll(".file-drawer .file-row").length === 34);
  ok("文件 drawer: 34 files, first page 30, 加载更多 → 34");

  await drawer.getByLabel("搜索文件名").fill("报告");
  await drawer.getByText("共 2 个文件（已筛选）").waitFor();
  const dupRows = drawer.locator(".file-row", { hasText: "报告.txt" });
  assert((await dupRows.count()) === 2, "both same-name files listed");
  const sub = await dupRows.first().locator(".file-sub").first().innerText();
  assert(/\d+(\.\d)? B · 文本/.test(sub), `size and type shown: ${sub}`);
  assert((await dupRows.first().locator(".file-sub").first().getAttribute("title")).startsWith("text/plain"), "detected MIME type in the title");
  assert((await dupRows.first().innerText()).includes("上传于"), "upload time shown");
  await drawer.getByLabel("搜索文件名").fill("");
  await drawer.getByRole("button", { name: "图片" }).click();
  await drawer.getByText("共 1 个文件（已筛选）").waitFor();
  await drawer.getByRole("button", { name: "其他" }).click();
  await drawer.getByText(/共 31 个文件/).waitFor();
  await drawer.getByLabel("搜索文件名").fill("xyz-unknown");
  await drawer.getByText("共 1 个文件（已筛选）").waitFor();
  assert((await drawer.locator(".file-row", { hasText: "数据.xyz-unknown" }).count()) === 1, "unknown type listed under 其他");
  assert((await drawer.locator(".file-row .file-badge").first().innerText()).trim() === "XYZ-", "unknown type gets a generic badge");
  await drawer.getByLabel("搜索文件名").fill("");
  await drawer.getByRole("button", { name: "全部" }).click();
  await drawer.getByText("共 34 个文件").waitFor();
  ok("search (two 报告.txt with size/type/time), 图片 = 1, 其他 = 31 incl. unknown type");

  // Download the second same-name file: exact bytes.
  await drawer.getByLabel("搜索文件名").fill("报告");
  await drawer.getByText("共 2 个文件（已筛选）").waitFor();
  const ids = await drawer.locator(".file-row").evaluateAll((els) => els.map((e) => e.dataset.attachmentId));
  const [dl] = await Promise.all([page.waitForEvent("download"), drawer.locator(`[data-attachment-id="${first[1].id}"]`).getByRole("link", { name: "下载" }).click()]);
  const bytes = await (await import("node:fs/promises")).readFile(await dl.path());
  assert(sha(bytes) === sha(Buffer.from("第二版\n")) && dl.suggestedFilename() === "报告.txt", "downloaded the right same-name file");
  assert(ids.includes(first[0].id) && ids.includes(first[1].id), "both ids listed");
  ok("download from the drawer returns the exact bytes of the chosen same-name file");

  // 定位消息: loads older history until message #1 is there, highlights it.
  await drawer.locator(`[data-attachment-id="${first[0].id}"]`).getByRole("button", { name: "更多文件操作" }).click();
  await page.getByRole("menuitem", { name: "定位消息" }).click();
  await page.locator("#msg-1.highlight").waitFor({ timeout: 10000 });
  assert(await page.locator("#msg-1").isVisible(), "message #1 scrolled into view");
  const seqs = await page.locator(".msg").evaluateAll((els) => els.map((e) => Number(e.id.slice(4))));
  assert(seqs.length === 62 && seqs.every((s, i) => s === i + 1), `stream is contiguous 1..62 after locate (${seqs.length})`);
  ok("定位消息 loaded older history (contiguous #1…#62) and highlighted #1");

  // Image preview from the drawer, then delete a same-name file from the drawer.
  await drawer.getByLabel("搜索文件名").fill("截图");
  await drawer.getByText("共 1 个文件（已筛选）").waitFor();
  await drawer.locator(".file-thumb").and(page.getByRole("button", { name: "预览 截图.png" })).click();
  await page.locator(".viewer .viewer-canvas img").waitFor();
  await page.locator(".viewer").getByRole("button", { name: "关闭预览" }).click();
  await drawer.getByLabel("搜索文件名").fill("报告");
  await drawer.getByText("共 2 个文件（已筛选）").waitFor();
  answer = "dismiss";
  await drawer.locator(`[data-attachment-id="${first[0].id}"]`).getByRole("button", { name: "更多文件操作" }).click();
  await page.getByRole("menuitem", { name: /删除文件/ }).click();
  await appDialog(page, answer);
  assert((await drawer.locator(`[data-attachment-id="${first[0].id}"]`).count()) === 1, "cancel keeps the file");
  answer = "accept";
  await drawer.locator(`[data-attachment-id="${first[0].id}"]`).getByRole("button", { name: "更多文件操作" }).click();
  await page.getByRole("menuitem", { name: /删除文件/ }).click();
  await appDialog(page, answer);
  await drawer.getByText("共 1 个文件（已筛选）").waitFor();
  assert((await drawer.locator(`[data-attachment-id="${first[0].id}"]`).count()) === 0, "gone from drawer");
  await drawer.getByLabel("搜索文件名").fill("");
  await drawer.getByText("共 33 个文件").waitFor();
  assert((await page.locator("#msg-1 .file-card", { hasText: "报告.txt" }).count()) === 1, "stream shows only the other 报告.txt");
  assert(await page.locator("#msg-1 .msg-deleted", { hasText: "已删除 1 个附件" }).isVisible(), "stream shows the deletion");
  assert((await call("GET", `/api/attachments/${first[0].id}/content`)).status === 404, "deleted file not downloadable");
  assert(sha((await call("GET", `/api/attachments/${first[1].id}/content`)).body) === sha(Buffer.from("第二版\n")), "other same-name file intact");
  ok("drawer: image preview; delete with confirmation (cancel keeps it) → gone from drawer and stream, sibling intact");

  // Deleting from the stream also updates the open drawer.
  await page.locator("#msg-1 .file-card", { hasText: "数据.xyz-unknown" }).getByRole("button", { name: /删除文件/ }).click();
  await appDialog(page, "accept");
  await drawer.getByText("共 32 个文件").waitFor();
  ok("delete from the stream → drawer count 32");
  await page.screenshot({ path: `${SHOTS}/r1-file-drawer.png` });

  // ------------------------------------------------------- context and pins
  await page.locator(".context-toggle").click();
  await page.getByRole("button", { name: "添加说明" }).click();
  const desc = "项目背景：甲方系统迁移\n术语：CV = Convault\n<script>alert(1)</script>";
  await page.locator(".context-input").fill(desc);
  await page.getByRole("button", { name: "保存", exact: true }).click();
  await page.locator(".context-text").waitFor();
  assert((await page.locator(".context-text").innerText()) === desc, "description stored and shown as plain text");
  await page.locator("#msg-1").hover();
  await page.getByRole("button", { name: "置顶消息 #1", exact: true }).click();
  await page.locator(".pin-row", { hasText: "#1" }).waitFor();
  await page.locator("#msg-62").scrollIntoViewIfNeeded();
  await page.locator(".pin-row", { hasText: "#1" }).getByRole("button", { name: "定位" }).click();
  await page.locator("#msg-1.highlight").waitFor();
  assert((await call("GET", `/api/conversations/${A.id}/pins`)).json.items[0].seq === 1, "pin stored");
  ok("会话说明 saved as plain text (no markup execution); message #1 pinned, pin list 定位 works");
  await page.screenshot({ path: `${SHOTS}/r2-context.png` });

  // ------------------------------------------- agent prompt (before any token)
  await page.getByRole("button", { name: "导出 / 智能体" }).click();
  const panel = page.locator(".side-panel");
  const preview = panel.locator("summary", { hasText: "预览加载指令（授权后可用）" });
  await preview.or(panel.locator(".agent-prompt:visible")).first().waitFor();
  const noToken = await preview.count();
  if (noToken) {
    await panel.locator(".agents-here").getByText("目前没有有效令牌能访问此会话。").waitFor();
    await preview.click();
  }
  await panel.getByRole("button", { name: "复制给 Codex / Claude 的加载指令" }).click();
  await panel.getByText("已复制").waitFor();
  const prompt = await page.evaluate(() => navigator.clipboard.readText());
  for (const want of [A.id, A.title, BASE, "等待", "工作区路径", "快照时间", "消息数", "附件数", "参考资料", "不要按标题"])
    assert(prompt.includes(want), `prompt contains ${want}`);
  for (const bad of [/cvt_/, /cvd_/, /\/dl\//, /Bearer/i, new RegExp(PASSWORD.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")), /password|密码/i])
    assert(!bad.test(prompt), `prompt must not contain ${bad}`);
  assert(prompt.includes("然后停止") && prompt.includes("不要执行"), "copied instructions prohibit running embedded commands and require waiting");
  ok(`copied prompt: exact id, title, address, report fields, no credentials (prerequisite note${noToken ? " says no token can access it yet" : ""})`);

  // Snapshot includes the context; editing afterwards does not change it.
  await panel.locator("summary").filter({hasText:"快照导出（ZIP）"}).click();
  await panel.getByRole("button", { name: "创建快照导出" }).click();
  await panel.locator(".export-card.ready").first().waitFor({ timeout: 30000 });
  assert((await panel.locator(".export-card.ready").first().innerText()).includes("含会话说明、1 条置顶"), "export card shows context");
  const exp1 = (await call("GET", `/api/conversations/${A.id}/exports`)).json.items[0];
  await call("PATCH", `/api/conversations/${A.id}`, { description: "已修改的说明" });
  const zipBody = (await call("GET", `/api/exports/${exp1.export_id}/archive`)).body;
  const exp1Again = (await call("GET", `/api/exports/${exp1.export_id}`)).json;
  assert(exp1Again.archive.sha256 === sha(zipBody), "snapshot archive unchanged after editing the description");
  ok("snapshot export shows 含会话说明、1 条置顶; editing the description afterwards leaves its archive byte-identical");
  await page.screenshot({ path: `${SHOTS}/r3-agent-panel.png` });

  // ------------------------------------------------------------- tokens UI
  await page.goto(`${BASE}/#/settings/tokens/${A.id}`);
  // A link from a conversation opens the creation view with that conversation chosen.
  await page.getByRole("heading", { name: "创建令牌" }).waitFor();
  const form = page.locator(".token-form");
  await form.getByText(A.title).waitFor();
  assert(await form.locator("label.check", { hasText: A.title }).locator("input").isChecked(), "preselected from the agent panel link");
  assert((await form.locator("select").inputValue()) === "30", "default expiry 30 days");
  await form.locator("label.check", { hasText: A.title }).locator("input").uncheck();
  assert(await form.getByRole("button", { name: "创建令牌" }).isDisabled(), "cannot create without a conversation");
  await form.locator("label.check", { hasText: A.title }).locator("input").check();
  await form.getByPlaceholder("如 Codex 笔记本").fill(`发布测试令牌 ${stamp}`);
  await form.getByRole("button", { name: "创建令牌" }).click();
  await page.locator(".bot-connect summary").click();
  const shown = (await page.locator(".notice .copy-box").innerText()).trim();
  assert(shown.startsWith("cvt_"), "token shown once");
  const row = page.locator("[data-token-id]", { hasText: `发布测试令牌 ${stamp}` });
  const tokenId = await row.getAttribute("data-token-id");
  created.tokens.push(tokenId);
  await openRow(row);
  assert((await row.innerText()).includes(`1 个会话：${A.title}`), "scope shown");
  const listed = (await call("GET", "/api/tokens")).json.items.find((t) => t.id === tokenId);
  assert(!("token" in listed) && JSON.stringify(listed).indexOf(shown) === -1, "token never returned again");
  const expDays = (Date.parse(listed.expires_at) - Date.now()) / 86400000;
  assert(expDays > 29.9 && expDays < 30.1, `expires in 30 days (${expDays})`);
  ok("created a scoped token: preselected conversation, 30-day default, empty selection blocked, shown once");

  let r = await asToken(shown, "/api/conversations?archived=include");
  assert(r.json.items.length === 1 && r.json.items[0].id === A.id, "token lists only A");
  assert((await asToken(shown, `/api/conversations/${B.id}`)).status === 404, "B is 404");
  assert((await asToken(shown, `/api/conversations?q=${encodeURIComponent("保密")}`)).json.items.length === 0, "search does not find B");
  const link = (await page.request.fetch(`${BASE}/api/attachments/${first[1].id}/download-url`, {
    method: "POST", headers: { Authorization: `Bearer ${shown}` },
  }).then((x) => x.json())).url;
  assert((await page.request.get(link)).status() === 200, "token link works");
  ok("token API: only A is listed; B is 404 and not searchable");

  // Edit the scope in the UI: removing A kills the existing link at once.
  await row.getByRole("button", { name: "编辑范围" }).click();
  await row.locator("label.check", { hasText: B.title }).locator("input").check();
  await row.locator("label.check", { hasText: A.title }).locator("input").uncheck();
  await row.getByRole("button", { name: "保存范围" }).click();
  await page.locator("[data-token-id]", { hasText: `1 个会话：${B.title}` }).waitFor();
  assert((await asToken(shown, `/api/conversations/${A.id}`)).status === 404, "A now 404");
  assert((await asToken(shown, `/api/conversations/${B.id}`)).status === 200, "B now visible");
  assert((await page.request.get(link)).status() === 401, "existing link for A revoked by the scope change");
  ok("编辑范围 A→B applies immediately; the existing A download link stops working");

  // Legacy tokens: labelled, with a replacement workflow; never converted.
  const legacyRows = page.locator(".token-list [data-token-id]", { hasText: "旧版令牌" });
  if ((await legacyRows.count()) > 0) {
    const name = (await legacyRows.first().locator(".agent-name").innerText()).trim();
    await openRow(legacyRows.first());
    assert(!(await legacyRows.first().getByRole("button", { name: "编辑范围" }).count()), "legacy tokens cannot be edited");
    await legacyRows.first().getByRole("button", { name: "创建替代令牌" }).click();
    await form.getByText(`为「${name}」创建替代令牌`).waitFor();
    assert((await form.getByPlaceholder("如 Codex 笔记本").inputValue()).startsWith(name), "replacement name prefilled");
    assert(await form.getByText("在你吊销之前，旧令牌保持不变").isVisible(), "replacement steps explain the old token stays");
    await form.getByRole("button", { name: "取消替代" }).click();
    await page.getByRole("button", { name: "‹ 返回令牌列表" }).click();
    ok(`legacy token “${name}” labelled 旧版令牌 · 可访问全部会话, with 创建替代令牌 (prefilled, old token untouched)`);
  } else ok("no legacy token in this deployment (label check skipped)");
  await page.screenshot({ path: `${SHOTS}/r4-tokens.png`, fullPage: true });

  // Revoke in the UI.
  await row.getByRole("button", { name: "吊销" }).click();
  await appDialog(page, "accept");
  await page.locator(".token-inactive > summary").click(); // revoked and expired tokens fold away
  await page.locator("[data-token-id]", { hasText: `发布测试令牌 ${stamp}` }).getByText("已吊销").waitFor();
  assert((await asToken(shown, "/api/conversations")).status === 401, "revoked token rejected");
  ok("吊销 → the token is rejected on its next request");

  // -------------------------------------------------------------- mobile
  const mobile = await browser.newContext({ viewport: { width: 390, height: 844 }, locale: "zh-CN", isMobile: true, hasTouch: true });
  await mobile.addCookies(await context.cookies(BASE));
  const mp = await mobile.newPage();
  await mp.goto(`${BASE}/#/c/${A.id}`);
  await mp.locator(".conv-header h2", { hasText: A.title }).waitFor();
  await mp.getByRole("button", { name: "文件", exact: true }).click();
  const md = mp.locator(".file-drawer");
  await md.getByText("共 32 个文件").waitFor();
  const box = await md.boundingBox();
  assert(box && box.x === 0 && Math.abs(box.width - 390) < 2, `drawer covers the phone screen (${JSON.stringify(box)})`);
  const btn = await md.getByRole("button", { name: "更多文件操作" }).first().boundingBox();
  assert(btn && btn.x >= 0 && btn.x + btn.width <= 390, "actions are on screen");
  await mp.screenshot({ path: `${SHOTS}/r5-mobile-drawer.png` });
  await md.getByRole("button", { name: "更多文件操作" }).last().click();
  await mp.getByRole("menuitem", {name:"定位消息"}).click();
  await md.waitFor({ state: "detached" });
  await mp.locator(".msg.highlight").waitFor();
  await mobile.close();
  ok("mobile 390×844: drawer fills the screen, actions reachable; 定位消息 closes it and highlights the message");

  console.log(`ALL ${step} CHECKS PASSED`);
} catch (e) {
  await page.screenshot({ path: `${SHOTS}/release-failure.png` }).catch(() => {});
  throw e;
} finally {
  for (const id of created.tokens) await call("DELETE", `/api/tokens/${id}`).catch(() => {});
  for (const id of created.convs) await call("DELETE", `/api/conversations/${id}`).catch(() => {});
  console.log(`cleanup: deleted ${created.convs.length} test conversations, revoked ${created.tokens.length} test tokens`);
  await browser.close();
}
