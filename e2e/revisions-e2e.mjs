// Revisions, comparison, previews (SVG / GIF / raster) and resizable panes, end to end.
// Synthetic files only. A scripted executor (MCP over fetch, no model) submits two declared revisions of
// an original SVG; the browser opens the latest, compares versions, deletes one; a hostile SVG must not
// run scripts or fetch anything; GIFs stay still until played; panes resize by mouse and keyboard.
//   BASE_URL=... ADMIN_PASSWORD=... [SHOTS_DIR=...] node revisions-e2e.mjs
import { observePreviewBlobs, showsOriginalGif } from "./ui-helpers.mjs";
import { chromium } from "playwright";
import crypto from "node:crypto";
import zlib from "node:zlib";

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
const sha = (b) => crypto.createHash("sha256").update(b).digest("hex");
const key = () => "k-" + crypto.randomBytes(8).toString("hex");

// A synthetic "pelican on a bicycle" in three versions (same canvas, refined shapes).
const pelican = (v) =>
  Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 400 300">
<rect width="400" height="300" fill="#f4f1ea"/>
<circle cx="110" cy="230" r="${44 + v * 2}" fill="none" stroke="#333" stroke-width="6"/>
<circle cx="290" cy="230" r="${44 + v * 2}" fill="none" stroke="#333" stroke-width="6"/>
<path d="M110 230 L200 170 L290 230 M200 170 L180 120" stroke="#555" stroke-width="5" fill="none"/>
<ellipse cx="${190 + v * 6}" cy="${110 - v * 4}" rx="${46 - v * 3}" ry="${30 - v}" fill="${["#ddd", "#e8e2d4", "#f2ece0"][v]}" stroke="#444" stroke-width="3"/>
<path d="M${226 + v * 4} ${96 - v * 3} L${300 + v * 8} ${108 - v * 2} L${232 + v * 4} ${116 - v * 3} Z" fill="#e8a33d"/>
<text x="20" y="34" font-size="20" fill="#333">v${v + 1}</text></svg>`);

// Minimal two-frame GIF and a PNG, built without extra packages.
function gif() {
  return Buffer.from(
    "R0lGODlhoABkAIEAANw8PAAAAAAAAAAAACH/C05FVFNDQVBFMi4wAwEAAAAh+QQAHgAAACwAAAAAoABkAAAIzAABCBxIsKDBgwgTKlzIsKHDhxAjSpxIsaLFixgzatzIsaPHjyBDihxJsqTJkyhTqlzJsqXLlzBjypxJs6bNmzhz6tzJs6fPn0CDCh1KtKjRo0iTKl3KtKnTp1CjSp1KtarVq1izat3KtavXr2DDih1LtqzZs2jTql3Ltq3bt3Djyp1Lt67du3jz6t3Lt6/fv4ADCx5MuLDhw4gTK17MuLHjx5AjS55MubLly5gza97MubPnz6BDix5NurTp06hTq17NurXr17Bjyy4aEAAh+QQBHgABACwAAAAAoABkAIE8WtwAAAAAAAAAAAAIzAABCBxIsKDBgwgTKlzIsKHDhxAjSpxIsaLFixgzatzIsaPHjyBDihxJsqTJkyhTqlzJsqXLlzBjypxJs6bNmzhz6tzJs6fPn0CDCh1KtKjRo0iTKl3KtKnTp1CjSp1KtarVq1izat3KtavXr2DDih1LtqzZs2jTql3Ltq3bt3Djyp1Lt67du3jz6t3Lt6/fv4ADCx5MuLDhw4gTK17MuLHjx5AjS55MubLly5gza97MubPnz6BDix5NurTp06hTq17NurXr17Bjyy4aEAA7",
    "base64",
  );
}
function png(w, h, rgb) {
  const crcT = Array.from({ length: 256 }, (_, n) => {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
  });
  const crc = (b) => {
    let c = 0xffffffff;
    for (const x of b) c = crcT[(c ^ x) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (t, d) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(d.length);
    const td = Buffer.concat([Buffer.from(t), d]);
    const c = Buffer.alloc(4);
    c.writeUInt32BE(crc(td));
    return Buffer.concat([len, td, c]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const row = Buffer.concat([Buffer.from([0]), Buffer.from(Array.from({ length: w }, () => rgb).flat())]);
  const raw = Buffer.concat(Array.from({ length: h }, () => row));
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", ihdr), chunk("IDAT", zlib.deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
}

let rpc = 0;
async function mcp(token, name, args) {
  const r = await fetch(`${BASE}/mcp`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: ++rpc, method: "tools/call", params: { name, arguments: args } }),
  });
  const res = (await r.json()).result;
  return res.isError ? { error: res.content.map((c) => c.text).join(" ") } : res.structuredContent;
}
async function agentUpload(token, convId, name, data) {
  const b = await mcp(token, "begin_attachment_upload", { conversation_id: convId, filename: name, size_bytes: data.length, sha256: sha(data), idempotency_key: key() });
  const put = await fetch(b.upload.chunk_url.replace("{offset}", "0"), { method: "PUT", body: data, headers: { Authorization: `Bearer ${token}`, ...b.upload.headers } });
  assert(put.status === 200, `PUT ${put.status}`);
  assert((await mcp(token, "complete_attachment_upload", { upload_id: b.upload_id })).file_stored, "stored");
  return b.upload_id;
}

const browser = await chromium.launch();
async function session(viewport) {
  const context = await browser.newContext({ viewport, locale: "zh-CN", isMobile: viewport.width < 500, hasTouch: viewport.width < 500 });
  const page = await context.newPage();
  await observePreviewBlobs(page);
  const external = [];
  page.on("request", (r) => !r.url().startsWith(BASE) && !r.url().startsWith("data:") && external.push(r.url()));
  page.on("dialog", (d) => {
    throw new Error("unexpected dialog: " + d.message());
  });
  page.on("pageerror", (e) => {
    throw new Error("page error: " + e.message);
  });
  await page.goto(BASE);
  await page.locator('input[autocomplete="username"]').fill(process.env.ADMIN_USERNAME ?? "admin");
  await page.getByLabel("密码").fill(PASSWORD);
  await page.getByRole("button", { name: "登录" }).click();
  await page.locator(".sidebar").waitFor();
  const csrf = async () => (await context.cookies(BASE)).find((x) => x.name === "__Host-cv_csrf" || x.name === "cv_csrf")?.value ?? "";
  const call = async (method, path, data, headers = {}) => page.request.fetch(`${BASE}${path}`, { method, data, headers: { "X-CSRF-Token": await csrf(), ...headers } });
  const json = async (method, path, data, headers) => {
    const r = await call(method, path, data, headers);
    if (!r.ok()) throw new Error(`${method} ${path}: ${r.status()} ${await r.text()}`);
    return r.json();
  };
  return { context, page, call, json, external };
}

const cleanup = { convs: [], tokens: [] };
const A = await session({ width: 1440, height: 900 });
try {
  const { page, json, call } = A;
  // ------------------------------------------------------------ fixtures
  const conv = await json("POST", "/api/conversations", { title: `鹈鹕骑车 ${STAMP}` });
  const other = await json("POST", "/api/conversations", { title: `别处 ${STAMP}` });
  cleanup.convs.push(conv.id, other.id);
  const v1Bytes = pelican(0);
  const v1 = await json("POST", `/api/conversations/${conv.id}/uploads?filename=pelican.svg`, v1Bytes, { "Content-Type": "image/svg+xml" });
  await json("POST", `/api/conversations/${conv.id}/messages`, { text: "原稿：骑自行车的鹈鹕（合成）", attachment_ids: [v1.id] });
  const foreign = await json("POST", `/api/conversations/${other.id}/uploads?filename=foreign.svg`, pelican(1), { "Content-Type": "image/svg+xml" });
  await json("POST", `/api/conversations/${other.id}/messages`, { text: "别处的文件", attachment_ids: [foreign.id] });
  const ex = await json("POST", "/api/tokens", { name: `修订执行端 ${STAMP}（脚本）`, conversation_ids: [], permissions: ["read", "append_messages", "upload_attachments", "execute_work"], expires_in_days: 1 });
  cleanup.tokens.push(ex.id);
  const w = await json("POST", `/api/conversations/${conv.id}/work-items`, { title: `改进鹈鹕 ${STAMP}`, instructions: "改进剪影，让骑车姿势更自然。", material_ids: [], executor_token_id: ex.id });
  const wid = w.work_item.work_item_id;

  // Round 1: version 2 revises the original; an unrelated notes file is NOT a revision.
  let run = (await mcp(ex.token, "claim_work_item", { work_item_id: wid, idempotency_key: key() })).run_id;
  const v2Bytes = pelican(1);
  const u2 = await agentUpload(ex.token, conv.id, "pelican-v2.svg", v2Bytes);
  const un = await agentUpload(ex.token, conv.id, "render-notes.txt", Buffer.from("unrelated output"));
  const bad = await mcp(ex.token, "submit_work_result", { run_id: run, summary: "x", upload_ids: [u2], revisions: [{ upload_id: u2, revises_attachment_id: foreign.id }], idempotency_key: key() });
  assert(bad.error?.includes("same conversation"), `cross-conversation reference refused: ${JSON.stringify(bad)}`);
  const r2 = await mcp(ex.token, "submit_work_result", {
    run_id: run, upload_ids: [u2, un], idempotency_key: key(),
    summary: "第二版好了。剪影更利落，骑车姿势更自然；原稿没有改动。",
    details: `pelican-v2.svg sha256 ${sha(v2Bytes)}\nchecked with resvg`,
    revisions: [{ upload_id: u2, revises_attachment_id: v1.id, change_note: "剪影更利落，姿势更自然" }],
  });
  const a2 = r2.files[0].attachment_id;
  const aNotes = r2.files[1].attachment_id;
  // Round 2: version 3 revises version 2.
  await json("POST", `/api/work-items/${wid}/continue`, { text: "翅膀再收一点。" });
  run = (await mcp(ex.token, "claim_work_item", { work_item_id: wid, idempotency_key: key() })).run_id;
  const v3Bytes = pelican(2);
  const u3 = await agentUpload(ex.token, conv.id, "pelican-v3.svg", v3Bytes);
  const r3 = await mcp(ex.token, "submit_work_result", {
    run_id: run, upload_ids: [u3], idempotency_key: key(), summary: "第三版好了。翅膀收得更紧，整体更轻快。",
    revisions: [{ upload_id: u3, revises_attachment_id: a2, change_note: "翅膀收紧" }],
  });
  const a3 = r3.files[0].attachment_id;
  ok("original stored once; two declared revisions submitted; a reference to another conversation was refused");

  // Hostile SVG, a GIF and a PNG in their own messages.
  const hostile = Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="200" height="120" onload="alert('svg')">
<script>alert('script')</script><rect width="200" height="120" fill="#3a7"/>
<image width="200" height="120" href="https://example.com/track.png"/><image width="200" height="120" xlink:href="/etc/passwd"/>
<foreignObject width="200" height="120"><iframe xmlns="http://www.w3.org/1999/xhtml" src="https://example.com/"/></foreignObject></svg>`);
  const hs = await json("POST", `/api/conversations/${conv.id}/uploads?filename=hostile.svg`, hostile, { "Content-Type": "image/svg+xml" });
  const g = await json("POST", `/api/conversations/${conv.id}/uploads?filename=two-frames.gif`, gif(), { "Content-Type": "image/gif" });
  const longName = `一个非常非常长的文件名用来检查换行和截断是否正常显示-${STAMP}-photo-final-final-v7.png`;
  const p = await json("POST", `/api/conversations/${conv.id}/uploads?filename=${encodeURIComponent(longName)}`, png(320, 200, [40, 120, 200]), { "Content-Type": "image/png" });
  await json("POST", `/api/conversations/${conv.id}/messages`, { text: "安全测试 SVG", attachment_ids: [hs.id] });
  await json("POST", `/api/conversations/${conv.id}/messages`, { text: "动图和照片", attachment_ids: [g.id, p.id] });

  // ------------------------------------------------------------ the conversation and the viewer
  await page.goto(`${BASE}/#/c/${conv.id}`);
  const DRAFT = `草稿 ${STAMP}`;
  await page.locator(".composer textarea").fill(DRAFT);
  const latest = page.locator(`#att-${a3}`);
  await latest.waitFor();
  assert((await latest.locator(".thumb-badge", { hasText: "版本" }).count()) === 1, "latest result shows a quiet 版本 badge");
  assert(!(await page.locator(`#att-${aNotes} .link-btn`, { hasText: "版本" }).count()), "unrelated output has no version entry");
  const resultMsg = page.locator(".msg", { has: latest });
  assert((await resultMsg.locator(".msg-text").innerText()).startsWith("第三版好了"), "result says what is ready");
  await latest.scrollIntoViewIfNeeded();
  await page.waitForFunction(() => [...document.querySelectorAll(".thumb img")]
    .filter((i) => { const r = i.getBoundingClientRect(); return r.bottom > 0 && r.top < innerHeight; })
    .every((i) => i.complete && i.naturalWidth > 0), null, { timeout: 20000 });
  await shot(page, "rev-1-conversation");
  await latest.locator(".thumb").click();
  const viewer = page.locator(".viewer");
  await viewer.locator(".viewer-ver", { hasText: "第 3 版，共 3 版" }).waitFor();
  const info = await viewer.locator(".viewer-info").innerText();
  assert(info.includes("翅膀收紧") && info.includes(`修订执行端 ${STAMP}`) && info.includes("基于第 2 版修改"), "note, actor and base shown");
  await viewer.locator(".viewer-canvas img").evaluate((img) => img.complete || new Promise((r) => (img.onload = r)));
  await shot(page, "rev-2-viewer-latest");
  ok("the latest result opens in the viewer with its note, submitter, base version and version list");

  await viewer.getByRole("button", { name: "对比" }).click();
  const caps = viewer.locator(".viewer-pane figcaption");
  await caps.nth(1).waitFor();
  assert((await caps.nth(0).innerText()).startsWith("第 2 版") && (await caps.nth(1).innerText()).startsWith("第 3 版"), "defaults to predecessor vs selected");
  await page.waitForFunction(() => {
    const imgs = [...document.querySelectorAll(".viewer-canvas img")];
    return imgs.length === 2 && imgs.every((i) => i.complete && i.naturalWidth > 0 && i.getBoundingClientRect().width > 0);
  }).catch(async (error) => {
    console.error("Comparison layout", await viewer.locator(".viewer-pane").evaluateAll(panes => panes.map(pane => {
      const img = pane.querySelector("img");
      return { width: pane.clientWidth, images: pane.querySelectorAll("img").length, loaded: img?.complete, natural: img?.naturalWidth, rendered: img?.clientWidth, media: pane.querySelector(".viewer-canvas")?.firstElementChild?.className };
    })));
    throw error;
  });
  const ws = await viewer.locator(".viewer-canvas img").evaluateAll((imgs) => imgs.map((i) => i.getBoundingClientRect().width));
  assert(Math.abs(ws[0] - ws[1]) <= 1 && ws[0] > 200, `same scale for same-size versions: ${ws}`);
  await shot(page, "rev-3-compare-2-3");
  await viewer.getByLabel("与哪个版本对比").selectOption({ label: "第 1 版 · pelican.svg" });
  await caps.filter({ hasText: "第 1 版" }).waitFor();
  await shot(page, "rev-4-compare-1-3");
  ok("对比 shows predecessor and selected side by side at one scale; the original can be chosen instead");
  await page.keyboard.press("Escape");
  await viewer.waitFor({ state: "detached" });

  for (const [id, bytes] of [[v1.id, v1Bytes], [a2, v2Bytes], [a3, v3Bytes]]) {
    const r = await call("GET", `/api/attachments/${id}/content`);
    assert(sha(await r.body()) === sha(bytes), `bytes of ${id} unchanged`);
  }
  assert((await json("GET", `/api/attachments/${aNotes}/revisions`)).linked === false, "notes file not linked");
  ok("all three versions keep their exact bytes (SHA-256); the unrelated output stays separate");

  // ------------------------------------------------------------ hostile SVG, GIF, raster
  // Only requests caused by opening the SVG count (a proxy may inject its own page scripts, e.g.
  // Cloudflare's analytics beacon, when the page loads).
  A.external.length = 0;
  await page.locator(`#att-${hs.id} .thumb`).click();
  await viewer.locator(".viewer-canvas img").waitFor();
  await page.waitForTimeout(800);
  assert(A.external.length === 0, `no external requests: ${A.external}`);
  assert((await page.locator("svg script, foreignObject").count()) === 0, "no uploaded markup in the DOM");
  const src = await viewer.locator(".viewer-canvas img").getAttribute("src");
  assert(src === `/api/attachments/${hs.id}/view`, "only the rasterized view is shown");
  const ct = (await call("GET", src)).headers()["content-type"];
  assert(ct === "image/webp", `view is a raster image (${ct})`);
  await page.keyboard.press("Escape");
  ok("a hostile SVG is shown only as a rasterized image: no script, no dialog, no external request");

  await page.locator(`#att-${g.id} .thumb`).click(); // the play mark: opens playing
  const gimg = viewer.locator(".viewer-canvas img");
  await gimg.waitFor();
  assert(await showsOriginalGif(gimg, gif()), "plays the original");
  await viewer.getByRole("button", { name: "暂停" }).click();
  assert((await gimg.getAttribute("src")).endsWith("/thumbnail"), "paused shows the still frame");
  await viewer.getByRole("button", { name: "播放动图" }).click();
  assert(await showsOriginalGif(gimg, gif()), "plays again");
  await viewer.getByRole("button", { name: "暂停" }).click();
  await viewer.getByRole("button", { name: "下一个" }).click();
  await viewer.locator(".viewer-title", { hasText: STAMP }).waitFor();
  const pimg = viewer.locator(".viewer-canvas img");
  await pimg.evaluate((img) => img.complete || new Promise((r) => (img.onload = r)));
  assert((await pimg.evaluate((i) => i.naturalWidth)) === 320, "raster shown from the original");
  await viewer.getByRole("button", { name: "100%" }).click();
  assert(Math.round((await pimg.boundingBox()).width) === 320, "100% shows actual pixels");
  await shot(page, "rev-5-long-name-raster");
  await page.keyboard.press("Escape");
  ok("GIF opens playing from its play mark, pauses to a still frame and plays again; ‹ › moves to the next image; a raster image opens at fit / 100%");

  // ------------------------------------------------------------ deleting one version
  await json("DELETE", `/api/attachments/${a2}`);
  await page.reload();
  await page.locator(`#att-${a3} .thumb`).click();
  await viewer.locator(".viewer-version.gone", { hasText: "第 2 版已删除" }).waitFor();
  assert((await viewer.locator(".viewer-version:not(.gone)").count()) === 2, "versions 1 and 3 remain");
  assert((await call("GET", `/api/attachments/${a2}/view`)).status() === 404, "deleted preview not served");
  assert((await call("GET", `/api/attachments/${a2}/thumbnail`)).status() === 404, "deleted thumbnail not served");
  await shot(page, "rev-6-deleted-version");
  await page.keyboard.press("Escape");
  ok("deleting version 2 leaves 1 and 3 linked; it shows as deleted and its previews are not served");

  // ------------------------------------------------------------ resizable panes
  await page.locator(".composer textarea").fill(DRAFT);
  const sideW0 = Math.round((await page.locator(".sidebar").boundingBox()).width);
  const sep = page.getByRole("separator", { name: "调整会话列表宽度" });
  const box = await sep.boundingBox();
  await page.mouse.move(box.x + box.width / 2, 300);
  await page.mouse.down();
  await page.mouse.move(box.x + 40, 300, { steps: 5 }); // 2026-11-14: the sidebar is 220–320 px
  await page.mouse.up();
  const sideW = async () => Math.round((await page.locator(".sidebar").boundingBox()).width);
  const w1 = await sideW();
  assert(Math.abs(w1 - (sideW0 + 40)) <= 6, `dragged sidebar ${sideW0} → ~${sideW0 + 40}px (${w1})`);
  await sep.focus();
  await page.keyboard.press("ArrowRight");
  assert((await sideW()) === w1 + 16, "keyboard +16");
  await page.locator(".conv-header").getByRole("button", { name: /^任务/ }).click();
  const panelSep = page.getByRole("separator", { name: "调整右侧面板宽度" });
  await panelSep.focus();
  const pw0 = Math.round((await page.locator(".side-panel").boundingBox()).width);
  await page.keyboard.press("Shift+ArrowLeft");
  const pw1 = Math.round((await page.locator(".side-panel").boundingBox()).width);
  assert(pw1 === Math.min(pw0 + 64, 420), `panel grows to the left by keyboard, up to 420 px (${pw0} → ${pw1})`);
  await shot(page, "rev-7-resized");
  assert((await page.locator(".composer textarea").inputValue()) === DRAFT, "draft kept while resizing");
  await page.reload();
  await page.locator(".sidebar").waitFor();
  assert((await sideW()) === w1 + 16, "sidebar width remembered after reload");
  await page.setViewportSize({ width: 1000, height: 800 });
  await page.waitForTimeout(200);
  assert((await sideW()) <= 400, `clamped for a smaller window (${await sideW()})`);
  const mainW = Math.round((await page.locator(".main").boundingBox()).width);
  assert(mainW >= 590, `conversation keeps room (${mainW})`);
  await sep.focus();
  await page.keyboard.press("Enter");
  assert((await sideW()) === 252, "Enter resets to the default (252px, 2026-11-14)");
  ok("panes resize by dragging and keyboard, are remembered per browser, clamp in a smaller window and reset with Enter; the draft survived resizing");

  // ------------------------------------------------------------ phone
  const B = await session({ width: 390, height: 844 });
  await B.page.goto(`${BASE}/#/c/${conv.id}`);
  assert((await B.page.locator(".resizer").count()) === 0 || !(await B.page.locator(".resizer").first().isVisible()), "no resizers on a phone");
  await B.page.locator(`#att-${a3} .thumb`).click();
  const bv = B.page.locator(".viewer");
  await bv.getByRole("button", { name: "对比" }).click();
  await bv.getByRole("group", { name: "切换版本" }).waitFor();
  assert((await bv.locator(".viewer-pane").count()) === 1, "one version at a time on a phone");
  await bv.getByRole("button", { name: /^第 1 版$/ }).click();
  await bv.locator("figcaption", { hasText: "第 1 版" }).waitFor();
  const overflow = await B.page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  assert(overflow <= 1, `no horizontal scroll (${overflow})`);
  await shot(B.page, "rev-8-phone-compare");
  await B.page.keyboard.press("Escape");
  await B.page.locator(`#att-${p.id} .thumb`).click();
  await shot(B.page, "rev-9-phone-long-name");
  await B.context.close();
  ok("on a phone the comparison is a version switch, and long names wrap without horizontal scrolling");
  console.log(`ALL ${step} CHECKS PASSED`);
} finally {
  for (const id of cleanup.convs) await A.json("DELETE", `/api/conversations/${id}`).catch(() => {});
  for (const id of cleanup.tokens) await A.json("DELETE", `/api/tokens/${id}`).catch(() => {});
  console.log(`cleanup: deleted ${cleanup.convs.length} test conversation(s), revoked ${cleanup.tokens.length} test token(s)`);
  await browser.close();
}
