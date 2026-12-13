// Drag-and-drop upload test against a running deployment.
//   BASE_URL=https://convault.example ADMIN_PASSWORD=... [DIST_DIR=../frontend/dist] node dnd-e2e.mjs
// Run inside mcr.microsoft.com/playwright:v1.62.1-noble (see README).
//
// Two kinds of drag are exercised:
//  - "native": Chromium's real drag pipeline via CDP Input.dispatchDragEvent with files on disk.
//    The browser builds the DataTransfer itself (protected during dragover, files only on drop),
//    as for an OS drag. It is still not a drag from a desktop file manager.
//  - "synthetic": page-dispatched DragEvents, used where exact event control is needed.
// DIST_DIR serves a local frontend build in place of the deployed one (to test before deploying).
import { chromium } from "playwright";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const BASE = process.env.BASE_URL ?? "http://127.0.0.1:8080";
const PASSWORD = process.env.ADMIN_PASSWORD;
const DIST = process.env.DIST_DIR;
const sha = (b) => crypto.createHash("sha256").update(b).digest("hex");
let step = 0;
const ok = (msg) => console.log(`✓ ${++step}. ${msg}`);
function assert(c, msg) {
  if (!c) throw new Error(`ASSERTION FAILED: ${msg}`);
}

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dnd-"));
const mk = (name, buf) => {
  const p = path.join(dir, name);
  fs.writeFileSync(p, buf);
  return { name, path: p, sha: sha(buf) };
};
const fText = mk("说明.txt", Buffer.from("拖拽上传：消息流\n"));
const fUnknown = mk("样本.zzqx", crypto.randomBytes(5000));
const fPdf = mk("合同.pdf", Buffer.from("%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n"));
const fBig = mk("大文件.bin", crypto.randomBytes(3 * 1024 * 1024));
const fSlow = mk("切换会话.bin", crypto.randomBytes(1024 * 1024));

const browser = await chromium.launch();
const ctx = await browser.newContext({ viewport: { width: 1400, height: 900 }, locale: "zh-CN" });
const page = await ctx.newPage();
page.on("pageerror", (e) => console.error("page error:", e.message));
let navigations = 0;
page.on("framenavigated", (f) => f === page.mainFrame() && navigations++);

if (DIST) {
  const origin = new URL(BASE).origin;
  await page.route(`${origin}/**`, async (route) => {
    const u = new URL(route.request().url());
    // Keep the deployment's response headers (CSP etc.) on the swapped-in page.
    if (u.pathname === "/" || u.pathname === "/index.html") {
      const real = await route.fetch();
      return route.fulfill({ response: real, body: fs.readFileSync(path.join(DIST, "index.html")) });
    }
    if (u.pathname.startsWith("/assets/")) return route.fulfill({ path: path.join(DIST, u.pathname) });
    return route.continue();
  });
}

const cdp = await ctx.newCDPSession(page);
async function center(sel) {
  const b = await page.locator(sel).first().boundingBox();
  return { x: b.x + b.width / 2, y: b.y + b.height / 2 };
}
// Native drag: enter, a few dragovers, then drop. Returns whether the overlay showed during the drag.
async function nativeDrop(sel, files) {
  const { x, y } = await center(sel);
  const data = { items: [], files: files.map((f) => f.path), dragOperationsMask: 1 };
  await cdp.send("Input.dispatchDragEvent", { type: "dragEnter", x, y, data });
  for (let i = 0; i < 3; i++) await cdp.send("Input.dispatchDragEvent", { type: "dragOver", x, y: y + i, data });
  const overlay = (await page.locator(".drop-overlay").count()) ? await page.locator(".drop-overlay").innerText() : null;
  await cdp.send("Input.dispatchDragEvent", { type: "drop", x, y: y + 2, data });
  return overlay;
}
const pendingCount = () => page.locator(".pending").count();
// Locator waits only: the app's CSP forbids the eval that page.waitForFunction needs.
async function waitDone(n) {
  await page.locator(".pending.done").nth(n - 1).waitFor({ timeout: 30000 });
  await page.locator(".pending.uploading").waitFor({ state: "detached", timeout: 30000 });
  const total = await pendingCount();
  assert(total === n, `expected ${n} pending uploads, got ${total}`);
}

async function newConversation(title) {
  await page.getByRole("button", { name: "新建会话" }).click();
  await page.getByPlaceholder(/会话名称，如/).fill(title);
  await page.getByRole("button", { name: "创建" }).click();
  await page.locator(".conv-header h2", { hasText: title }).waitFor();
  return page.url().split("#/c/")[1];
}

try {
  await page.goto(BASE);
  await page.locator('input[autocomplete="username"]').fill(process.env.ADMIN_USERNAME ?? "admin");
  await page.getByLabel("密码").fill(PASSWORD);
  await page.getByRole("button", { name: "登录" }).click();
  await page.locator(".empty-main h2, .return-head h2").first().waitFor(); // the welcome page, or 继续工作 when tasks are open
  const stamp = new Date().toISOString().slice(5, 19);
  const titleB = `拖放测试 B ${stamp}`;
  const convB = await newConversation(titleB);
  const titleA = `拖放测试 A ${stamp}`;
  const convA = await newConversation(titleA);
  ok(`logged in, created “${titleA}” and “${titleB}”`);

  const box = page.locator("textarea");
  await box.fill("草稿：拖放过程中必须保留");

  const ov1 = await nativeDrop(".stream", [fText]);
  assert(ov1 && ov1.includes(titleA), `overlay names destination conversation (got ${ov1})`);
  await waitDone(1);
  ok(`native drop on message stream → uploaded; overlay “${ov1.trim()}”`);

  await nativeDrop("textarea", [fUnknown, fPdf, fBig]);
  await waitDone(4);
  ok("native drop of 3 files (unknown .zzqx, .pdf, 3 MB) on the composer textarea → uploaded");

  await nativeDrop(".conv-header", [fPdf]);
  await waitDone(5);
  ok("native drop on the conversation header → uploaded");
  assert((await box.inputValue()) === "草稿：拖放过程中必须保留", "draft preserved");
  ok("message draft unchanged by drops");

  // A file dropped outside the panel must not be opened by the browser.
  const navBefore = navigations;
  await nativeDrop(".sidebar", [fText]);
  await page.waitForTimeout(800);
  assert(navigations === navBefore && page.url().includes(convA), "no navigation after drop outside panel");
  assert((await pendingCount()) === 5, "drop outside the panel adds nothing");
  ok("native drop on the sidebar: browser did not open the file, nothing added");

  // Synthetic sequence: dragover is cancelled for files, drop handled exactly once.
  const synth = await page.evaluate(() => {
    const dt = new DataTransfer();
    dt.items.add(new File([new TextEncoder().encode("synthetic")], "合成.txt", { type: "" }));
    const t = document.querySelector(".stream");
    const ev = (type) => {
      const e = new DragEvent(type, { dataTransfer: dt, bubbles: true, cancelable: true });
      t.dispatchEvent(e);
      return e.defaultPrevented;
    };
    return { enter: ev("dragenter"), over: ev("dragover"), drop: ev("drop") };
  });
  assert(synth.over && synth.drop, `file dragover/drop prevented ${JSON.stringify(synth)}`);
  await waitDone(6);
  assert((await pendingCount()) === 6, "synthetic drop added exactly one file");
  ok("synthetic file drag: dragover/drop prevented, one drop → one upload");

  // Text drags stay native: not cancelled, so text can still be dropped into the textarea.
  const textDrag = await page.evaluate(() => {
    const dt = new DataTransfer();
    dt.setData("text/plain", "拖入的文字");
    const t = document.querySelector("textarea");
    const e = new DragEvent("dragover", { dataTransfer: dt, bubbles: true, cancelable: true });
    t.dispatchEvent(e);
    const d = new DragEvent("drop", { dataTransfer: dt, bubbles: true, cancelable: true });
    t.dispatchEvent(d);
    return { over: e.defaultPrevented, drop: d.defaultPrevented, overlay: !!document.querySelector(".drop-overlay") };
  });
  assert(!textDrag.over && !textDrag.drop && !textDrag.overlay, `text drag left to the browser ${JSON.stringify(textDrag)}`);
  ok("text drag: not cancelled, no overlay");

  // Send, then download every original and compare bytes.
  await page.getByRole("button", { name: "发送" }).click();
  await page.locator(".file-card", { hasText: "大文件.bin" }).waitFor();
  const msgs = await (await page.request.get(`${BASE}/api/conversations/${convA}/messages?limit=10`)).json();
  const atts = msgs.items.flatMap((m) => m.attachments ?? []);
  const expected = { "说明.txt": fText.sha, "样本.zzqx": fUnknown.sha, "合同.pdf": fPdf.sha, "大文件.bin": fBig.sha };
  for (const a of atts) {
    if (!(a.original_name in expected)) continue;
    const body = await (await page.request.get(`${BASE}/api/attachments/${a.id}/content`)).body();
    assert(sha(body) === expected[a.original_name] && a.sha256 === expected[a.original_name], `checksum ${a.original_name}`);
  }
  assert(atts.length === 6, `6 attachments in the sent message (got ${atts.length})`);
  ok("sent; downloaded originals match local SHA-256 (txt, unknown, pdf, 3 MB)");

  // Switching conversations during an upload: it stays bound to the conversation it was dropped in.
  await cdp.send("Network.enable");
  await cdp.send("Network.emulateNetworkConditions", { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: 150 * 1024 });
  await nativeDrop(".stream", [fSlow]);
  await page.locator(".pending.uploading").waitFor();
  await page.evaluate((id) => (location.hash = `#/c/${id}`), convB);
  await page.locator(".conv-header h2", { hasText: titleB }).waitFor();
  assert((await pendingCount()) === 0, "upload does not appear in the other conversation");
  await page.evaluate((id) => (location.hash = `#/c/${id}`), convA);
  await page.locator(".conv-header h2", { hasText: titleA }).waitFor();
  assert((await pendingCount()) === 1, "pending upload still listed after switching back");
  await cdp.send("Network.emulateNetworkConditions", { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });
  await waitDone(1);
  await page.getByRole("button", { name: "发送" }).click();
  await page.locator(".file-card", { hasText: "切换会话.bin" }).waitFor();
  const a2 = (await (await page.request.get(`${BASE}/api/conversations/${convA}/messages?limit=10`)).json()).items.flatMap((m) => m.attachments ?? []);
  const slow = a2.find((a) => a.original_name === "切换会话.bin");
  assert(slow && slow.sha256 === fSlow.sha, "slow upload landed in conversation A with the right checksum");
  const b2 = (await (await page.request.get(`${BASE}/api/conversations/${convB}/messages?limit=10`)).json()).items;
  assert(b2.length === 0, "conversation B untouched");
  ok("switched conversations mid-upload: upload kept its progress and stayed in the original conversation");

  // Remove the disposable conversations again.
  const jar = await ctx.cookies();
  const csrf = (jar.find((c) => c.name === "__Host-cv_csrf") ?? jar.find((c) => c.name === "cv_csrf"))?.value ?? "";
  for (const id of [convA, convB]) {
    const r = await page.request.delete(`${BASE}/api/conversations/${id}`, { headers: { "X-CSRF-Token": csrf } });
    assert(r.status() === 200, `cleanup delete ${id}: ${r.status()}`);
  }
  ok("deleted the two test conversations");

  console.log(`ALL ${step} CHECKS PASSED`);
} finally {
  await browser.close();
  fs.rmSync(dir, { recursive: true, force: true });
}
