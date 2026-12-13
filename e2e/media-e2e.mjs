// GIF and video previews, and several deliverables in one task round. Synthetic files only; a scripted
// executor (MCP over fetch, no model). Needs FIXTURES with clip.webm (VP9, at least 3 seconds), clip.mp4 (H.264), clip.mkv.
//   BASE_URL=... ADMIN_PASSWORD=... FIXTURES=... [SHOTS_DIR=...] node media-e2e.mjs
// Playwright's Chromium has no H.264 decoder: the MP4 shows the "cannot play" message here, while real
// Chrome/Safari play it. VP9 WebM is used for actual playback and seeking.
import { observePreviewBlobs, showsOriginalGif } from "./ui-helpers.mjs";
import { chromium } from "playwright";
import crypto from "node:crypto";
import fs from "node:fs";

const BASE = process.env.BASE_URL ?? "http://127.0.0.1:8080";
const PASSWORD = process.env.ADMIN_PASSWORD;
const SHOTS = process.env.SHOTS_DIR;
const FIX = process.env.FIXTURES;
const STAMP = "M" + crypto.randomBytes(3).toString("hex").toUpperCase();
let step = 0;
const ok = (msg) => console.log(`✓ ${++step}. ${msg}`);
function assert(c, msg) {
  if (!c) throw new Error(`ASSERTION FAILED: ${msg}`);
}
const shot = async (p, name) => SHOTS && p.screenshot({ path: `${SHOTS}/${name}.png` });
const sha = (b) => crypto.createHash("sha256").update(b).digest("hex");
const key = () => "k-" + crypto.randomBytes(8).toString("hex");
const svg = (fill, extra = "") => Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 120"><rect width="200" height="120" fill="#f4f1ea"/><circle cx="100" cy="60" r="34" fill="${fill}">${extra}</circle></svg>`);
const GIF = Buffer.from(
  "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",
  "base64",
);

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
  await observePreviewBlobs(page);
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
  const webm = fs.readFileSync(`${FIX}/clip.webm`);
  // Read the original fixture independently, before uploading. Playback and the card
  // must agree with the local file even when a different fixture is used.
  const originalDuration = await page.evaluate((base64) => new Promise((resolve, reject) => {
    const probe = document.createElement("video");
    probe.onloadedmetadata = () => { URL.revokeObjectURL(probe.src); resolve(probe.duration); };
    probe.onerror = () => { URL.revokeObjectURL(probe.src); reject(new Error("Cannot read local WebM fixture")); };
    probe.src = URL.createObjectURL(new Blob([Uint8Array.from(atob(base64), c => c.charCodeAt(0))], {type: "video/webm"}));
  }), webm.toString("base64"));
  assert(Number.isFinite(originalDuration) && originalDuration >= 3, "WebM fixture must support seeking past 2.2 seconds");
  const mp4 = fs.readFileSync(`${FIX}/clip.mp4`);
  const mkv = fs.readFileSync(`${FIX}/clip.mkv`);
  const conv = await json("POST", "/api/conversations", { title: `动画 ${STAMP}` });
  cleanup.convs.push(conv.id);
  const ex = await json("POST", "/api/tokens", { name: `媒体执行端 ${STAMP}（脚本）`, conversation_ids: [], permissions: ["read", "append_messages", "upload_attachments", "execute_work"], expires_in_days: 1 });
  cleanup.tokens.push(ex.id);
  const w = await json("POST", `/api/conversations/${conv.id}/work-items`, { title: `做动画 ${STAMP}`, instructions: "先画一版静态图。", executor_token_id: ex.id });
  const wid = w.work_item.work_item_id;
  // Round 1: one still SVG.
  let run = (await mcp(ex.token, "claim_work_item", { work_item_id: wid, idempotency_key: key() })).run_id;
  const still = svg("#e8a33d");
  const u1 = await agentUpload(ex.token, conv.id, "drawing.svg", still);
  const r1 = await mcp(ex.token, "submit_work_result", { run_id: run, summary: "静态版好了。", upload_ids: [u1], idempotency_key: key() });
  const a1 = r1.files[0].attachment_id;
  // Round 2: the animation in several formats. Only the SVG is declared a revision of round 1's SVG.
  await json("POST", `/api/work-items/${wid}/continue`, { text: "让它动起来，另外给 GIF 和视频。", material_ids: [a1] });
  run = (await mcp(ex.token, "claim_work_item", { work_item_id: wid, idempotency_key: key() })).run_id;
  const anim = svg("#e8a33d", '<animate attributeName="r" values="30;40;30" dur="2s" repeatCount="indefinite"/>');
  const ups = [await agentUpload(ex.token, conv.id, "drawing-animated.svg", anim), await agentUpload(ex.token, conv.id, "drawing.gif", GIF),
    await agentUpload(ex.token, conv.id, "drawing.webm", webm), await agentUpload(ex.token, conv.id, "drawing.mp4", mp4),
    await agentUpload(ex.token, conv.id, "drawing.mkv", mkv)];
  const r2 = await mcp(ex.token, "submit_work_result", {
    run_id: run, upload_ids: ups, idempotency_key: key(),
    summary: "动画好了：SVG 本身会动，另附 GIF、WebM 和 MP4 方便预览。", details: "2s loop; ffmpeg exports",
    revisions: [{ upload_id: ups[0], revises_attachment_id: a1, change_note: "加入动画" }],
  });
  const [aSvg, aGif, aWebm, aMp4, aMkv] = r2.files.map((f) => f.attachment_id);
  ok("round 2 delivered five formats in one result; only the animated SVG is declared a revision of round 1's SVG");

  // ------------------------------------------------------------ stream: one explanation, then the deliverables
  await page.goto(`${BASE}/#/c/${conv.id}`);
  const result = page.locator(".msg", { has: page.locator(`#att-${aWebm}`) });
  await result.waitFor();
  assert((await result.locator(".work-tag").innerText()).includes("第 2 轮"), "result labelled as round 2");
  const card = page.locator(`#att-${aWebm}`);
  await card.locator(".video-duration").waitFor({ timeout: 15000 });
  const label = await card.locator(".video-duration").innerText();
  const parts = /^(?:(\d+):)?([0-5]?\d):([0-5]\d)$/.exec(label);
  assert(parts && Number(parts[1] ?? 0) * 3600 + Number(parts[2]) * 60 + Number(parts[3]) === Math.round(originalDuration),
    `duration on the card: ${label}, original: ${originalDuration}s`);
  assert((await page.locator(`#att-${aGif} .play-mark`).count()) === 1, "GIF thumbnail shows a play mark");
  assert((await page.locator(`#att-${aMkv}`).locator(".download-btn").count()) === 1 && !(await page.locator(`#att-${aMkv} .video-poster`).count()), "MKV is a plain download card");
  await result.scrollIntoViewIfNeeded();
  await shot(page, "media-1-round-in-stream");
  ok("the round reads as one message with its deliverables: GIF with a play mark, video cards with duration, MKV as download");

  // ------------------------------------------------------------ GIF
  await page.locator(`#att-${aGif} .thumb`).click();
  const viewer = page.locator(".viewer");
  const gimg = viewer.locator(".viewer-canvas img");
  await gimg.waitFor();
  assert(await showsOriginalGif(gimg, GIF), "opening from the play mark starts the animation");
  await viewer.getByRole("button", { name: "暂停" }).click();
  assert(new URL(await gimg.evaluate((img) => img.src)).pathname.endsWith("/thumbnail"), "paused shows the still frame");
  await viewer.getByRole("button", { name: "播放动图" }).click();
  assert(await showsOriginalGif(gimg, GIF), "plays again");
  const chips = await viewer.locator(".viewer-round-files .chip").allInnerTexts();
  assert(chips.join(",") === "drawing-animated.svg,drawing.gif,drawing.webm,drawing.mp4,drawing.mkv", `round chips: ${chips}`);
  await shot(page, "media-2-gif-viewer");
  ok("GIF: play / pause from an obvious control; the viewer shows the round's five files");

  // ------------------------------------------------------------ video
  const ranges = [];
  page.on("response", (r) => r.url().includes(`${aWebm}/view`) && ranges.push(r.status()));
  await viewer.locator(".viewer-round-files .chip", { hasText: "drawing.webm" }).click();
  const video = viewer.locator(".viewer-canvas video");
  await video.waitFor();
  await page.waitForFunction(() => document.querySelector(".viewer-canvas video")?.readyState >= 1, null, { timeout: 15000 });
  const v0 = await video.evaluate((v) => ({ paused: v.paused, autoplay: v.autoplay, controls: v.controls, muted: v.muted, duration: v.duration }));
  assert(v0.paused && !v0.autoplay && v0.controls && Math.abs(v0.duration - originalDuration) < 0.2, `no autoplay, native controls: ${JSON.stringify(v0)}`);
  await video.evaluate((v) => v.play());
  await page.waitForFunction(() => document.querySelector(".viewer-canvas video").currentTime > 0.3, null, { timeout: 10000 });
  await video.evaluate((v) => new Promise((r) => { v.onseeked = r; v.currentTime = 2.2; }));
  const t = await video.evaluate((v) => v.currentTime);
  assert(t >= 2.1, `seeked to ${t}`);
  await video.evaluate((v) => v.pause());
  assert(ranges.includes(206), `range responses used for streaming (${ranges})`);
  await shot(page, "media-3-video-viewer");
  await viewer.locator(".viewer-round-files .chip", { hasText: "drawing.mp4" }).click();
  await page.waitForFunction(() => document.querySelector(".viewer-canvas video")?.readyState >= 1 || document.querySelector(".viewer-msg"), null, { timeout: 15000 });
  const mp4Plays = await page.evaluate(async () => {
    const v = document.querySelector(".viewer-canvas video");
    if (!v) return "message";
    try {
      await v.play();
      await new Promise((r) => setTimeout(r, 1200));
      const t = v.currentTime;
      v.pause();
      return t > 0.3 ? "plays" : "stalls";
    } catch (e) {
      return "error: " + e.name;
    }
  });
  console.log(`  (H.264 MP4 in this Playwright Chromium: ${mp4Plays})`);
  // A file the browser cannot decode explains itself and offers the download.
  const broken = await json("POST", `/api/conversations/${conv.id}/uploads?filename=broken.webm`, webm.subarray(0, 4000), { "Content-Type": "video/webm" });
  await json("POST", `/api/conversations/${conv.id}/messages`, { text: "坏掉的视频", attachment_ids: [broken.id] });
  await page.keyboard.press("Escape");
  await page.locator(`#att-${broken.id} .video-poster`).click({ timeout: 15000 });
  await page.locator(".viewer video").evaluate((v) => v.play().catch(() => {}));
  await viewer.locator(".viewer-msg", { hasText: "无法在浏览器中播放" }).waitFor({ timeout: 15000 });
  assert((await viewer.locator(".viewer-msg a", { hasText: "下载原文件" }).count()) === 1, "download offered");
  await page.keyboard.press("Escape");
  ok("video: plays in the app on request (no autoplay), seeks via range requests; an undecodable format explains itself and offers the download");

  // ------------------------------------------------------------ the task panel and revisions
  await page.goto(`${BASE}/#/c/${conv.id}/w/${wid}`);
  const latest = page.locator(".work-panel section[aria-label='最新结果']");
  await latest.waitFor();
  const lt = await latest.innerText();
  assert(lt.includes("第 2 轮") && lt.includes("基于 drawing.svg"), `round and its source shown: ${lt.slice(0, 200)}`);
  assert((await page.locator(".work-panel details.work-earlier", { hasText: "之前的结果（1）" }).count()) === 1, "round 1 folded");
  await shot(page, "media-4-panel-round");
  const fam = await json("GET", `/api/attachments/${aSvg}/revisions`);
  assert(fam.versions.map((v) => v.attachment_id).join() === [a1, aSvg].join(), "SVG revision family: round-1 SVG then animated SVG");
  for (const x of [aGif, aWebm, aMp4]) assert((await json("GET", `/api/attachments/${x}/revisions`)).linked === false, "other formats not revisions");
  ok("the panel shows round 2 with its source; revisions stay file-level (SVG only), other formats are not grouped as versions");

  // ------------------------------------------------------------ access
  const anon = await fetch(`${BASE}/api/attachments/${aWebm}/view`);
  assert(anon.status === 401, `anonymous view refused (${anon.status})`);
  const outsiderConv = await json("POST", "/api/conversations", { title: `别处 ${STAMP}` });
  cleanup.convs.push(outsiderConv.id);
  const outsider = await json("POST", "/api/tokens", { name: `outsider ${STAMP}`, conversation_ids: [outsiderConv.id], permissions: ["read"], expires_in_days: 1 });
  cleanup.tokens.push(outsider.id);
  const o = await fetch(`${BASE}/api/attachments/${aWebm}/view`, { headers: { Authorization: `Bearer ${outsider.token}`, Range: "bytes=0-99" } });
  assert(o.status === 404, `out-of-scope token refused (${o.status} ${await o.text()} token=${outsider.token ? "set" : "missing"})`);
  const ok206 = await fetch(`${BASE}/api/attachments/${aWebm}/view`, { headers: { Authorization: `Bearer ${ex.token}`, Range: "bytes=0-99" } });
  assert(ok206.status === 206 && ok206.headers.get("content-range")?.startsWith("bytes 0-99/"), "in-scope token gets a range");
  await json("DELETE", `/api/attachments/${aWebm}`);
  const gone = await page.request.get(`${BASE}/api/attachments/${aWebm}/view`, { headers: { Range: "bytes=0-99" } });
  assert(gone.status() === 404, `deleted video no longer streams (${gone.status()})`);
  ok("media requests use the normal authorization: anonymous 401, out of scope 404, deleted 404, ranges for the allowed");

  // ------------------------------------------------------------ phone
  const B = await session({ width: 390, height: 844 });
  await B.page.goto(`${BASE}/#/c/${conv.id}`);
  await B.page.locator(`#att-${aMp4}`).scrollIntoViewIfNeeded();
  const overflow = await B.page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  assert(overflow <= 1, `no horizontal scroll (${overflow})`);
  await shot(B.page, "media-5-phone");
  await B.page.locator(`#att-${aGif} .thumb`).click();
  await B.page.locator(".viewer .viewer-canvas img").waitFor();
  await shot(B.page, "media-6-phone-gif");
  await B.context.close();
  ok("phone: the round's cards fit; the GIF opens playing in the full-screen viewer");
  console.log(`ALL ${step} CHECKS PASSED`);
} finally {
  for (const id of cleanup.convs) await A.json("DELETE", `/api/conversations/${id}`).catch(() => {});
  for (const id of cleanup.tokens) await A.json("DELETE", `/api/tokens/${id}`).catch(() => {});
  console.log(`cleanup: deleted ${cleanup.convs.length} test conversation(s), revoked ${cleanup.tokens.length} test token(s)`);
  await browser.close();
}
