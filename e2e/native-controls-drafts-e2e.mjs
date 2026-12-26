// Native-Safari findings reproduced through application paths, with synthetic data.
// BASE_URL=... ADMIN_PASSWORD=... VIDEO_FIXTURE=... [BROWSER=webkit] [BASELINE=1] node native-controls-drafts-e2e.mjs
// Playwright WebKit is a regression check, not a substitute for native Safari acceptance.
import { chromium, webkit } from "playwright";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import crypto from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const base = process.env.BASE_URL;
const browser = await (process.env.BROWSER === "webkit" ? webkit : chromium).launch();
const context = await browser.newContext({ locale: "en-US", viewport: { width: 1100, height: 900 } });
const page = await context.newPage();
const failures = [], errors = [];
page.on("pageerror", e => errors.push(e.message));
const check = (value, name) => { console.log(`${value ? "PASS" : "FAIL"}: ${name}`); if (!value) failures.push(name); };
let cid, json;
const uploadDir = await mkdtemp(join(tmpdir(), "convault-upload-"));
try {
  await page.goto(base);
  await page.locator('input[autocomplete="username"]').fill(process.env.ADMIN_USERNAME ?? "admin");
  await page.getByLabel("Password", { exact: true }).fill(process.env.ADMIN_PASSWORD);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await page.locator(".sidebar").waitFor();
  let csrf = (await context.cookies()).find(c => /cv_csrf/.test(c.name)).value;
  json = async (method, path, data) => {
    const r = await page.request.fetch(base + path, { method, data, headers: { "X-CSRF-Token": csrf } });
    assert(r.ok(), `${method} ${path}: ${r.status()}`); return r.json();
  };
  cid = (await json("POST", "/api/conversations", { title: `Native follow-up ${crypto.randomBytes(4).toString("hex")}` })).id;
  const upload = await page.request.post(`${base}/api/conversations/${cid}/uploads?filename=controls.mp4`, {
    data: await fs.readFile(process.env.VIDEO_FIXTURE), headers: { "X-CSRF-Token": csrf, "Content-Type": "video/mp4" },
  });
  assert(upload.ok()); const video = await upload.json();
  await json("POST", `/api/conversations/${cid}/messages`, { text: "Keyboard video", attachment_ids: [video.id] });
  await page.goto(`${base}/#/c/${cid}`);
  await page.getByRole("button", { name: "Play video controls.mp4", exact: true }).click();
  const viewer = page.locator(".viewer");
  const media = viewer.locator("video");
  await media.waitFor();
  await viewer.getByRole("button", { name: "Close preview", exact: true }).focus();
  await page.keyboard.press("Tab");
  check(await media.evaluate(el => document.activeElement === el), "Tab from Close enters the native video");
  // Chromium and WebKit may expose different native controls; neither may be skipped by app preventDefault.
  await media.focus();
  await media.evaluate(el => { el.dataset.tabPrevented = "unset"; window.addEventListener("keydown", e => {
    el.dataset.tabPrevented = String(e.defaultPrevented);
  }, { once: true }); });
  await page.keyboard.press("Tab");
  check(await media.getAttribute("data-tab-prevented") === "false", "Tab originating in native media is not cancelled by the viewer");
  await media.focus();
  await page.keyboard.press("Shift+Tab");
  check(await page.evaluate(() => !!document.activeElement?.closest(".viewer")), "Shift+Tab from the player stays in the preview");
  await viewer.getByRole("button", { name: "Close preview", exact: true }).focus();
  await page.keyboard.press("Shift+Tab");
  check(await page.evaluate(() => !!document.activeElement?.closest(".viewer")), "reverse boundary still stays in the preview");
  await page.keyboard.press("Escape");
  await viewer.waitFor({ state: "detached" });

  const box = page.getByLabel("Message", { exact: true });
  const input = page.locator('input[type="file"]').first();
  await box.waitFor();
  const file = { name: "failed-unsent.txt", mimeType: "text/plain", buffer: Buffer.from("Unsent content must survive failure and reload.") };
  // Re-select the same file. Two in-memory payloads get different lastModified timestamps.
  const originalFile = join(uploadDir, file.name);
  await writeFile(originalFile, file.buffer);
  // A final, non-retriable response deterministically reaches the same error->persistence path as
  // the transient failed hint observed before Safari navigation. It does not prove unload timing.
  await page.route("**/api/upload-sessions/*/chunks/*", route => route.fulfill({ status: 400, contentType: "application/json", body: JSON.stringify({ detail: "Synthetic upload rejection" }) }));
  await box.fill("KEEP-TEXT-DRAFT");
  await input.setInputFiles(originalFile);
  await page.locator(".pending.error", { hasText: file.name }).waitFor();
  const key = `convault.draft.u${(await json("GET", "/api/auth/me")).user_id}.uploads:${cid}`;
  check(await page.evaluate(k => !!localStorage.getItem(k), key), "failed unsent upload remains in the saved queue");
  await page.reload();
  await box.waitFor();
  await page.unroute("**/api/upload-sessions/*/chunks/*");
  const restored = page.locator(".pending", { hasText: file.name });
  check(await restored.count() === 1 && await restored.getByRole("button", { name: "Choose again" }).count() === 1, "reload restores the failed file with Choose again");
  check(await restored.count() === 1 && (await restored.innerText()).includes("Synthetic upload rejection"), "restored failed file keeps its actual failure reason");
  check(await box.inputValue() === "KEEP-TEXT-DRAFT", "text draft survives the upload failure and reload");
  check(await page.getByRole("button", { name: "Send", exact: true }).isDisabled(), "recovered failed attachment still prevents sending an incomplete draft");
  await input.setInputFiles(originalFile);
  await page.locator(".pending.done", { hasText: file.name }).waitFor();
  check(await page.locator(".pending", { hasText: file.name }).count() === 1, "choosing the original file replaces its recovered row");
  await page.getByRole("button", { name: "Send", exact: true }).click();
  await page.locator(".msg[id]", { hasText: "KEEP-TEXT-DRAFT" }).waitFor();
  await page.reload(); await box.waitFor();
  check(await page.locator(".pending").count() === 0 && await box.inputValue() === "", "sending clears the file and text drafts across reload");

  await page.route("**/api/upload-sessions/*/chunks/*", route => route.fulfill({ status: 400, contentType: "application/json", body: '{"detail":"Synthetic upload rejection"}' }));
  await input.setInputFiles({ ...file, name: "remove-failed.txt" });
  const removed = page.locator(".pending.error", { hasText: "remove-failed.txt" });
  await removed.waitFor();
  await removed.getByRole("button", { name: "Remove remove-failed.txt", exact: true }).click();
  await page.reload(); await box.waitFor();
  check(await page.locator(".pending").count() === 0, "explicitly removed failed upload stays removed after reload");
  await input.setInputFiles({ ...file, name: "signout-failed.txt" });
  await page.locator(".pending.error", { hasText: "signout-failed.txt" }).waitFor();
  await page.getByRole("button", { name: /^Account:/ }).click();
  await page.getByRole("menuitem", { name: "Sign out", exact: true }).click();
  await page.getByRole("button", { name: "Sign in", exact: true }).waitFor();
  check(await page.evaluate(() => !Object.keys(localStorage).some(k => k.startsWith("convault.draft."))), "sign-out clears failed upload drafts too");
  await page.unrouteAll({ behavior: "wait" });
  await page.locator('input[autocomplete="username"]').fill(process.env.ADMIN_USERNAME ?? "admin");
  await page.getByLabel("Password", { exact: true }).fill(process.env.ADMIN_PASSWORD);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await page.locator(".sidebar").waitFor();
  csrf = (await context.cookies()).find(c => /cv_csrf/.test(c.name)).value;
  check(errors.length === 0, `no browser errors (${errors.join("; ")})`);
  console.log(JSON.stringify({ browser: process.env.BROWSER ?? "chromium", failures }));
  if (!process.env.BASELINE) assert.equal(failures.length, 0, failures.join("; "));
} finally {
  await rm(uploadDir, { recursive: true, force: true });
  if (cid) await json("DELETE", `/api/conversations/${cid}`);
  await browser.close();
}
