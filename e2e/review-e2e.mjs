// Readability pass for tasks: materials listed once per attachment, the latest result first, long
// historical text folded with show more / less (reading position kept), concise new results with
// details folded, and revisions labelled in the viewer. Synthetic data; a scripted executor (no model).
//   BASE_URL=... ADMIN_PASSWORD=... [SHOTS_DIR=...] node review-e2e.mjs
import { chromium } from "playwright";
import crypto from "node:crypto";

const BASE = process.env.BASE_URL ?? "http://127.0.0.1:8080";
const PASSWORD = process.env.ADMIN_PASSWORD;
const SHOTS = process.env.SHOTS_DIR;
const STAMP = "V" + crypto.randomBytes(3).toString("hex").toUpperCase();
let step = 0;
const ok = (msg) => console.log(`✓ ${++step}. ${msg}`);
function assert(c, msg) {
  if (!c) throw new Error(`ASSERTION FAILED: ${msg}`);
}
const shot = async (p, name) => SHOTS && p.screenshot({ path: `${SHOTS}/${name}.png` });
const sha = (b) => crypto.createHash("sha256").update(b).digest("hex");
const key = () => "k-" + crypto.randomBytes(8).toString("hex");
const svg = (fill, w = 60) => Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 120"><rect width="200" height="120" fill="#f4f1ea"/><ellipse cx="100" cy="60" rx="${w}" ry="34" fill="${fill}"/></svg>`);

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
async function agentUpload(token, convId, name, data) {
  const b = await mcp(token, "begin_attachment_upload", { conversation_id: convId, filename: name, size_bytes: data.length, sha256: sha(data), idempotency_key: key() });
  const put = await fetch(b.upload.chunk_url.replace("{offset}", "0"), { method: "PUT", body: data, headers: { Authorization: `Bearer ${token}`, ...b.upload.headers } });
  assert(put.status === 200, `PUT ${put.status}`);
  await mcp(token, "complete_attachment_upload", { upload_id: b.upload_id });
  return b.upload_id;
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
  const json = async (method, path, data, headers = {}) => {
    const r = await page.request.fetch(`${BASE}${path}`, { method, data, headers: { "X-CSRF-Token": await csrf(), ...headers } });
    if (!r.ok()) throw new Error(`${method} ${path}: ${r.status()} ${await r.text()}`);
    return r.json();
  };
  return { context, page, json };
}

const cleanup = { convs: [], tokens: [] };
const A = await session({ width: 1440, height: 900 });
try {
  const { page, json } = A;
  const conv = await json("POST", "/api/conversations", { title: `审阅 ${STAMP}` });
  cleanup.convs.push(conv.id);
  const up = (name, data) => json("POST", `/api/conversations/${conv.id}/uploads?filename=${encodeURIComponent(name)}`, data, { "Content-Type": "image/svg+xml" });
  const draft = await up("pelican-draft.svg", svg("#ddd"));
  const note = await json("POST", `/api/conversations/${conv.id}/messages`, { text: "原稿：鹈鹕（合成）", attachment_ids: [draft.id] });
  const twin = await up("pelican-draft.svg", svg("#9cf")); // same name, different file
  const twinMsg = await json("POST", `/api/conversations/${conv.id}/messages`, { text: "另一份同名文件", attachment_ids: [twin.id] });
  const ex = await json("POST", "/api/tokens", { name: `审阅执行端 ${STAMP}（脚本）`, conversation_ids: [], permissions: ["read", "append_messages", "upload_attachments", "execute_work"], expires_in_days: 1 });
  cleanup.tokens.push(ex.id);
  const w = await json("POST", `/api/conversations/${conv.id}/work-items`, {
    title: `改进鹈鹕 ${STAMP}`, instructions: "基于原稿完善。", material_ids: [note.id, draft.id], executor_token_id: ex.id,
  });
  const wid = w.work_item.work_item_id;
  // Round 1: an old-style verbose result (hashes and checks in the text).
  let run = (await mcp(ex.token, "claim_work_item", { work_item_id: wid, idempotency_key: key() })).run_id;
  const v1 = svg("#e8e2d4", 62);
  const u1 = await agentUpload(ex.token, conv.id, "pelican-revised-v1.svg", v1);
  const verbose = `第一轮修订完成：${"保留配色与构图，调整轮廓、羽翼和车架几何；".repeat(8)}提交 pelican-revised-v1.svg（${v1.length} 字节，SHA-256 ${sha(v1)}）。已通过 XML 解析、无外部资源/脚本检查及浏览器渲染目视检查。原件 ${draft.id} 校验一致，未覆盖、未重传。`;
  const r1 = await mcp(ex.token, "submit_work_result", { run_id: run, summary: verbose, upload_ids: [u1], idempotency_key: key() });
  const a1 = r1.files[0].attachment_id;
  // Follow-up references the original again and round 1's file, plus the same-name twin.
  await json("POST", `/api/work-items/${wid}/continue`, { text: "第二轮：在第一版基础上强化喙和骑行姿态。", material_ids: [draft.id, a1, twin.id] });
  run = (await mcp(ex.token, "claim_work_item", { work_item_id: wid, idempotency_key: key() })).run_id;
  const v2 = svg("#f2ece0", 66);
  const u2 = await agentUpload(ex.token, conv.id, "pelican-revised-v2.svg", v2);
  await mcp(ex.token, "submit_work_result", {
    run_id: run, upload_ids: [u2], idempotency_key: key(),
    summary: "第二版好了。我加强了喙和骑行姿态，可以在下面和上一版对比。",
    details: `pelican-revised-v2.svg ${v2.length} bytes, sha256 ${sha(v2)}\nXML parse ok; no external refs; rendered with resvg`,
    revisions: [{ upload_id: u2, revises_attachment_id: a1, change_note: "加强喙和骑行姿态" }],
  });
  // The round-1 relationship was not declared at the time: the admin links it explicitly.
  await json("PUT", `/api/attachments/${a1}/revision`, { revises_attachment_id: draft.id });

  // ------------------------------------------------------------ the task panel
  await page.goto(`${BASE}/#/c/${conv.id}/w/${wid}`);
  const panel = page.locator(".work-panel");
  await panel.locator(".work-detail").waitFor();
  const heads = await panel.locator("h5").allInnerTexts();
  assert(heads[0].startsWith("最新结果"), `panel leads with the latest result: ${heads}`); // may carry the 新 tag
  assert((await panel.locator("section[aria-label='最新结果']").innerText()).includes("第二版好了"), "latest result is round 2");
  const mats = panel.locator("section[aria-label='资料'] .work-material-file");
  const names = await mats.locator(".work-file-name").allInnerTexts();
  assert(names.filter((n) => n === "pelican-draft.svg").length === 2 && names.length === 3, `each attachment once, same-name twin separate: ${names}`);
  const draftRow = mats.filter({ has: page.locator(`img[src="/api/attachments/${draft.id}/thumbnail"]`) });
  assert((await draftRow.count()) === 1, "the original appears exactly once");
  const src = await draftRow.locator(".work-material-src").innerText();
  assert(src.includes(`出自 #${note.seq}`) && src.includes("引用"), `source links kept: ${src}`);
  assert((await panel.locator("details.work-earlier", { hasText: "之前的结果（1）" }).count()) === 1, "round 1 folded");
  await panel.locator("section[aria-label='资料']").scrollIntoViewIfNeeded();
  await page.waitForFunction(() => [...document.querySelectorAll(".work-file-thumb")].filter((i) => { const r = i.getBoundingClientRect(); return i.offsetParent && r.bottom > 0 && r.top < innerHeight; }).every((i) => i.complete && i.naturalWidth > 0), null, { timeout: 20000 });
  assert(!(await draftRow.locator(".tag", { hasText: "新版本" }).count()), "the original is not tagged as a new version");
  await shot(page, "review-1-materials");
  ok("the panel leads with the latest result; each file appears once with its source links; the same-name file stays separate; round 1 is folded");

  // ------------------------------------------------------------ concise result, details folded
  const latestMsg = page.locator(".msg", { hasText: "第二版好了" });
  assert((await latestMsg.locator(".msg-text").innerText()).startsWith("第二版好了"), "short summary shown");
  assert((await latestMsg.locator("details.msg-details").getAttribute("open")) === null, "details folded");
  assert(!(await latestMsg.locator(".msg-text").innerText()).includes("sha256"), "no hashes in the summary");
  ok("the new result reads as a short message; hashes and checks are under 详情");

  // ------------------------------------------------------------ long historical text
  await page.locator(".work-panel").getByRole("button", { name: "关闭任务面板" }).click();
  const old = page.locator(".msg", { hasText: "第一轮修订完成" });
  await old.scrollIntoViewIfNeeded();
  const toggle = old.getByRole("button", { name: "展开全文" });
  const top0 = (await old.locator(".msg-text").boundingBox()).y;
  const h0 = (await old.locator(".msg-text").boundingBox()).height;
  await toggle.click();
  const top1 = (await old.locator(".msg-text").boundingBox()).y;
  const h1 = (await old.locator(".msg-text").boundingBox()).height;
  assert(Math.abs(top1 - top0) <= 2 && h1 > h0 + 40, `expands downwards in place (${top0}→${top1}, ${h0}→${h1})`);
  assert((await old.locator(".msg-text").innerText()).includes(sha(v1)), "full text kept");
  const less = old.getByRole("button", { name: "收起" });
  await less.scrollIntoViewIfNeeded();
  const y0 = (await less.boundingBox()).y;
  await less.click();
  const y1 = (await old.getByRole("button", { name: "展开全文" }).boundingBox()).y;
  assert(Math.abs(y1 - y0) <= 3, `collapsing keeps the reader's place (${y0}→${y1})`);
  await shot(page, "review-2-long-text");
  ok("a long historical result expands downwards in place and collapses without moving the reader");

  // ------------------------------------------------------------ revisions in the viewer
  await page.locator(`#att-${(await json("GET", `/api/attachments/${a1}/revisions`)).latest_attachment_id} .thumb`).click();
  const viewer = page.locator(".viewer");
  await viewer.locator(".viewer-ver", { hasText: "第 3 版，共 3 版" }).waitFor();
  const list = await viewer.locator(".viewer-versions").innerText();
  assert(list.includes("第 1 版 · 原稿") && list.includes(`审阅执行端 ${STAMP}`), `labels and submitters: ${list}`);
  await viewer.getByRole("button", { name: "对比" }).click();
  await viewer.locator(".viewer-pane figcaption").nth(1).waitFor();
  await viewer.getByLabel("与哪个版本对比").selectOption({ label: "第 1 版 · pelican-draft.svg" });
  await viewer.locator("figcaption", { hasText: "原稿" }).waitFor();
  await page.keyboard.press("Escape");
  for (const [id, b] of [[draft.id, svg("#ddd")], [twin.id, svg("#9cf")], [a1, v1]]) {
    const r = await page.request.get(`${BASE}/api/attachments/${id}/content`);
    assert(sha(await r.body()) === sha(b), `bytes unchanged for ${id}`);
  }
  assert((await json("GET", `/api/attachments/${twin.id}/revisions`)).linked === false, "same-name twin not linked");
  ok("the viewer labels version 1 as 原稿, names each submitter and compares with the original; bytes unchanged");

  // ------------------------------------------------------------ phone
  const B = await session({ width: 390, height: 844 });
  await B.page.goto(`${BASE}/#/c/${conv.id}/w/${wid}`);
  await B.page.locator(".work-panel .work-detail").waitFor();
  const overflow = await B.page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  assert(overflow <= 1, `no horizontal scroll on a phone (${overflow})`);
  await B.page.locator(".work-panel section[aria-label='资料']").scrollIntoViewIfNeeded();
  await shot(B.page, "review-3-phone-materials");
  await B.context.close();
  ok("the task panel fits a phone without horizontal scrolling");
  void twinMsg;
  console.log(`ALL ${step} CHECKS PASSED`);
} finally {
  for (const id of cleanup.convs) await A.json("DELETE", `/api/conversations/${id}`).catch(() => {});
  for (const id of cleanup.tokens) await A.json("DELETE", `/api/tokens/${id}`).catch(() => {});
  console.log(`cleanup: deleted ${cleanup.convs.length} test conversation(s), revoked ${cleanup.tokens.length} test token(s)`);
  await browser.close();
}
