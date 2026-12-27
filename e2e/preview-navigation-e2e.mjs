// BASE_URL=... ADMIN_PASSWORD=... [BROWSER=webkit] [BASELINE=1] node preview-navigation-e2e.mjs
import { chromium, webkit } from "playwright";
import assert from "node:assert/strict";
import crypto from "node:crypto";

const base = process.env.BASE_URL ?? "http://127.0.0.1:8080";
const browser = await (process.env.BROWSER === "webkit" ? webkit : chromium).launch();
// The delayed revision below must reach Playwright routing even after a WebKit reload.
const context = await browser.newContext({ serviceWorkers: "block", locale: "en-US", viewport: { width: 908, height: 897 } });
const page = await context.newPage();
const failures = [], errors = [];
page.on("pageerror", e => errors.push(e.message));
const check = (condition, name) => { console.log(`${condition ? "PASS" : "FAIL"}: ${name}`); if (!condition) failures.push(name); };
let cid, json;
try {
  await page.goto(base);
  await page.locator('input[autocomplete="username"]').fill(process.env.ADMIN_USERNAME ?? "admin");
  await page.getByLabel("Password", { exact: true }).fill(process.env.ADMIN_PASSWORD);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await page.locator(".sidebar").waitFor();
  const csrf = (await context.cookies(base)).find(c => /cv_csrf/.test(c.name))?.value ?? "";
  json = async (method, path, data) => {
    const r = await page.request.fetch(base + path, { method, data, headers: { "X-CSRF-Token": csrf } });
    assert(r.ok(), `${method} ${path}: ${r.status()}`);
    return r.json();
  };
  cid = (await json("POST", "/api/conversations", { title: "Preview QA " + crypto.randomBytes(4).toString("hex") })).id;
  const attachments = [];
  for (const [name, text] of [["alpha.txt", "ALPHA original text"], ["beta.txt", "BETA original text"]]) {
    const r = await page.request.post(`${base}/api/conversations/${cid}/uploads?filename=${name}`, { data: Buffer.from(text), headers: { "X-CSRF-Token": csrf, "Content-Type": "application/octet-stream" } });
    assert(r.ok()); attachments.push(await r.json());
  }
  await json("POST", `/api/conversations/${cid}/messages`, { text: "Disposable preview checks", attachment_ids: attachments.map(a => a.id) });
  await page.goto(`${base}/#/c/${cid}`);
  const viewer = page.locator(".viewer"), drawer = page.locator(".file-drawer");
  const close = () => viewer.getByRole("button", { name: "Close preview", exact: true });
  const text = page.locator(".text-preview-scroll");
  const openDrawer = async () => {
    // Reopen in the current conversation, as a user does. A same-URL goto reloads the
    // whole document and aborts polling; it does not exercise preview navigation.
    if (await viewer.count()) await close().click();
    if (!await drawer.count()) await page.getByRole("button", { name: /^Files/ }).first().click();
    await drawer.getByRole("button", { name: "Preview alpha.txt", exact: true }).click();
    await text.waitFor();
  };

  await openDrawer();
  await close().focus();
  await page.keyboard.press("Shift+Tab");
  check(await page.evaluate(() => !!document.activeElement?.closest(".viewer")), "Shift+Tab stays in the preview");
  await viewer.locator("summary").last().focus();
  await page.keyboard.press("Tab");
  check(await page.evaluate(() => !!document.activeElement?.closest(".viewer")), "Tab stays in the preview");
  await close().focus();
  await page.keyboard.press("Escape");
  await page.waitForTimeout(100);
  check(await viewer.count() === 0 && await drawer.count() === 1, "Escape closes only the preview, preserving the file drawer");
  check(await page.evaluate(() => document.activeElement?.getAttribute("aria-label") === "Preview alpha.txt"), "Escape restores focus to the source file");

  await openDrawer();
  await viewer.locator("select.text-encoding").focus();
  await page.keyboard.press("Escape");
  await page.waitForTimeout(100);
  check(await viewer.count() === 0 && await drawer.count() === 1, "Escape from encoding control closes preview only");
  if (await viewer.count()) await close().click();
  await openDrawer();
  const find = viewer.locator('input[type="search"]');
  await find.fill("ALPHA");
  await find.press("Escape");
  check(await find.inputValue() === "" && await viewer.count() === 1 && await drawer.count() === 1, "first search Escape clears the term only");
  await find.press("Escape");
  check(await viewer.count() === 0 && await drawer.count() === 1, "second search Escape closes the preview only");

  // A delayed B reply must not replace A after the reader has switched back.
  if (await drawer.count()) await drawer.getByRole("button", { name: "Close the file list", exact: true }).click();
  await page.getByRole("button", { name: "Preview alpha.txt", exact: true }).first().click();
  await text.waitFor();
  let release, entered;
  const gate = new Promise(r => { release = r; });
  const requested = new Promise(r => { entered = r; });
  await page.route(`**/api/attachments/${attachments[1].id}/revisions`, async route => {
    const response = await route.fetch(); entered(); await gate; await route.fulfill({ response });
  });
  await viewer.getByRole("button", { name: "Next", exact: true }).click();
  await requested;
  const back = page.waitForResponse(r => r.url().endsWith(`/api/attachments/${attachments[0].id}/revisions`));
  await viewer.getByRole("button", { name: "Previous", exact: true }).click();
  await back;
  release();
  await page.waitForTimeout(350);
  check((await text.count()) === 1 && (await text.innerText()).includes("ALPHA original text"), "late previous-file response cannot replace the current preview");
  await page.unrouteAll({ behavior: "wait" });
  for (const width of [402, 320]) {
    await page.setViewportSize({ width, height: 780 });
    const toolbar = viewer.locator(".text-preview-toolbar");
    await toolbar.waitFor();
    check(await toolbar.evaluate(el => {
      const [encoding, wrap, copy] = [...el.querySelectorAll(".text-encoding, :scope > button")].map(b => b.getBoundingClientRect());
      const search = el.querySelector(".text-find").getBoundingClientRect();
      return search.bottom <= encoding.top && Math.abs(encoding.y - wrap.y) < 2 && Math.abs(wrap.y - copy.y) < 2 &&
        encoding.width >= 80 && el.scrollWidth <= el.clientWidth + 1;
    }), width + "px: encoding, wrap and copy share the row below search");
  }
  await close().click();
  check(errors.length === 0, `no browser errors (${errors.join("; ")})`);
  console.log(JSON.stringify({ browser: process.env.BROWSER ?? "chromium", failures }));
  if (!process.env.BASELINE) assert.equal(failures.length, 0, failures.join("; "));
} finally {
  if (cid) await json("DELETE", `/api/conversations/${cid}`);
  await browser.close();
}
