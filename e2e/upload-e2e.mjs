// Large chunked browser upload, verified by SHA-256 after downloading it again. Disposable data only:
// the conversation it creates is deleted at the end, also when a check fails.
//   BASE_URL=... ADMIN_PASSWORD=... [BIG_MB=175] [INTERRUPT=1] node upload-e2e.mjs
// INTERRUPT=1 (isolated deployments only) breaks chunks mid-transfer and reloads the page mid-upload,
// then checks that the upload resumes from the server's offset instead of starting over.
import { chromium } from "playwright";
import crypto from "node:crypto";
import fs from "node:fs";

const BASE = process.env.BASE_URL ?? "http://127.0.0.1:8080";
const PASSWORD = process.env.ADMIN_PASSWORD;
const MB = Number(process.env.BIG_MB ?? 175);
const INTERRUPT = process.env.INTERRUPT === "1";
const SHOTS = process.env.SHOTS_DIR ?? "screenshots";
let step = 0;
const ok = (msg) => console.log(`✓ ${++step}. ${msg}`);
function assert(c, msg) {
  if (!c) throw new Error(`ASSERTION FAILED: ${msg}`);
}

// A disposable random file, hashed while it is written. Its name is the original name the server must keep.
const name = `大文件-${MB}MB 测试.bin`;
fs.mkdirSync("/tmp/convault-e2e", { recursive: true });
const path = `/tmp/convault-e2e/${name}`;
const want = crypto.createHash("sha256");
{
  const fd = fs.openSync(path, "w");
  for (let left = MB * 1024 * 1024; left > 0; ) {
    const b = crypto.randomBytes(Math.min(left, 4 << 20));
    want.update(b);
    fs.writeSync(fd, b);
    left -= b.length;
  }
  fs.closeSync(fd);
}
const size = fs.statSync(path).size;
const sha = want.digest("hex");

const browser = await chromium.launch();
const context = await browser.newContext({ viewport: { width: 1400, height: 900 }, locale: "zh-CN" });
const page = await context.newPage();
page.on("pageerror", (e) => console.error("page error:", e.message));
page.on("dialog", (d) => d.accept());
let convId = null;
const csrf = async () => (await context.cookies(BASE)).find((x) => x.name === "__Host-cv_csrf" || x.name === "cv_csrf")?.value ?? "";

try {
  await page.goto(BASE);
  await page.locator('input[autocomplete="username"]').fill(process.env.ADMIN_USERNAME ?? "admin");
  await page.getByLabel("密码").fill(PASSWORD);
  await page.getByRole("button", { name: "登录" }).click();
  await page.locator(".empty-main h2, .return-head h2").first().waitFor(); // the welcome page, or 继续工作 when tasks are open
  const title = `分块上传测试 ${new Date().toISOString().slice(5, 19)}`;
  const r = await page.request.post(`${BASE}/api/conversations`, { data: { title }, headers: { "X-CSRF-Token": await csrf() } });
  convId = (await r.json()).id;
  await page.goto(`${BASE}/#/c/${convId}`);
  await page.locator(".conv-header h2", { hasText: title }).waitFor();
  const config = await (await page.request.get(BASE + "/api/config")).json();
  assert(config.upload_chunk_bytes > 0 && config.upload_chunk_bytes < size, "fixture spans multiple configured chunks");
  ok(`disposable ${MB} MB file, configured chunk size ${config.upload_chunk_bytes} bytes`);

  const puts = []; // [offset, status, bytes acknowledged] of every chunk request the page made
  page.on("response", async (res) => {
    const m = res.url().match(/\/api\/upload-sessions\/[^/]+\/chunks\/(\d+)$/);
    if (!m || res.request().method() !== "PUT") return;
    const entry = [Number(m[1]), res.status(), 0];
    puts.push(entry);
    if (res.status() === 200) entry[2] = (await res.json()).received_bytes - entry[0];
  });

  if (INTERRUPT) {
    // Break the 3rd chunk request twice (connection reset while sending), then let it through.
    let seen = 0;
    await page.route("**/api/upload-sessions/*/chunks/*", async (route) => {
      seen++;
      if (seen === 3 || seen === 4) return route.abort("connectionreset");
      return route.continue();
    });
    await page.locator('input[type="file"]').setInputFiles(path);
    // Reload after both injected resets, once ~40% has been acknowledged by the server.
    let received = 0;
    for (let i = 0; i < 600 && (received < size * 0.4 || seen < 4); i++) {
      await page.waitForTimeout(250);
      const sessions = await page.evaluate(() =>
        Object.keys(localStorage).filter((k) => k.startsWith("convault.upload.")).map((k) => localStorage.getItem(k)),
      );
      if (sessions.length) {
        const s = await (await page.request.get(`${BASE}/api/upload-sessions/${sessions[0]}`)).json();
        received = s.received_bytes;
      }
    }
    assert(received > 0 && received < size, `upload in progress before reload (${received})`);
    const resets = seen >= 4;
    await page.unroute("**/api/upload-sessions/*/chunks/*");
    await page.reload();
    await page.locator(".conv-header h2", { hasText: title }).waitFor();
    const before = puts.length;
    await page.locator('input[type="file"]').setInputFiles(path); // the user adds the same file again
    await page.locator(".pending.done").waitFor({ timeout: 15 * 60 * 1000 });
    const firstAfter = puts[before]?.[0];
    assert(resets, "two chunk requests were reset");
    assert(firstAfter >= received, `after the reload the upload resumed at ${firstAfter} (server had ${received}), not at 0`);
    ok(`interrupted: 2 chunk requests reset and retried; page reloaded at ${(received / 2 ** 20).toFixed(0)} MB, re-adding the file resumed at offset ${firstAfter}`);
  } else {
    await page.locator('input[type="file"]').setInputFiles(path);
    await page.locator(".pending.done").waitFor({ timeout: 15 * 60 * 1000 });
  }
  const maxChunk = Math.max(...puts.map((p) => p[2]));
  const acked = puts.reduce((n, p) => n + p[2], 0);
  assert(maxChunk <= 8 * 2 ** 20, `largest chunk ${maxChunk}`);
  ok(`${puts.length} chunk requests seen (${puts.filter((p) => p[1] === 200).length} acknowledged, largest ${(maxChunk / 2 ** 20).toFixed(1)} MB; ${(acked / 2 ** 20).toFixed(0)} MB acknowledged in this browser)`);

  await page.locator("textarea").fill("分块上传的大文件");
  await page.getByRole("button", { name: "发送" }).click();
  await page.locator(".file-card", { hasText: name }).waitFor();
  const msgs = (await (await page.request.get(`${BASE}/api/conversations/${convId}/messages`)).json()).items;
  const att = msgs.at(-1).attachments[0];
  assert(att.size_bytes === size && att.sha256 === sha && att.original_name === name, `stored size/sha/name match (${att.sha256})`);
  ok(`sent; server-side size ${size} and SHA-256 match the local file, original name kept`);

  const dl = await page.request.get(`${BASE}/api/attachments/${att.id}/content`, { timeout: 15 * 60 * 1000 });
  const body = await dl.body();
  const got = crypto.createHash("sha256").update(body).digest("hex");
  assert(dl.status() === 200 && body.length === size && got === sha, `download sha ${got}`);
  ok(`downloaded ${(body.length / 2 ** 20).toFixed(0)} MB again: SHA-256 identical (${got.slice(0, 16)}…)`);
  await page.screenshot({ path: `${SHOTS}/upload-${MB}MB.png` });
  console.log(`ALL ${step} CHECKS PASSED`);
} catch (e) {
  await page.screenshot({ path: `${SHOTS}/upload-failure.png` }).catch(() => {});
  throw e;
} finally {
  if (convId) await page.request.delete(`${BASE}/api/conversations/${convId}`, { headers: { "X-CSRF-Token": await csrf() } }).catch(() => {});
  console.log(`cleanup: deleted the test conversation; removed the local test file`);
  fs.rmSync("/tmp/convault-e2e", { recursive: true, force: true });
  await browser.close();
}
