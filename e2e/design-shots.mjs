// Screenshots of the main screens for design review (desktop and phone), against a seeded test
// deployment. Read-only apart from staged uploads, which are removed again.
//   BASE_URL=… ADMIN_PASSWORD=… CID=<conversation id> PREFIX=after SHOTS_DIR=… node design-shots.mjs
import { chromium } from "playwright";

const BASE = process.env.BASE_URL ?? "http://127.0.0.1:18799";
const CID = process.env.CID;
const PREFIX = process.env.PREFIX ?? "shot";
const OUT = process.env.SHOTS_DIR ?? "./screenshots";
const shot = (page, name, opts = {}) => page.screenshot({ path: `${OUT}/${PREFIX}-${name}.png`, ...opts });

const browser = await chromium.launch();
async function session(viewport, opts = {}) {
  const context = await browser.newContext({ viewport, locale: "zh-CN", timezoneId: "Asia/Shanghai", ...opts });
  const page = await context.newPage();
  page.on("pageerror", (e) => console.error("page error:", e.message));
  page.on("dialog", (d) => d.dismiss());
  await page.goto(BASE);
  await page.fill('input[autocomplete="current-password"]', process.env.ADMIN_PASSWORD);
  await page.keyboard.press("Enter");
  await page.waitForSelector(".sidebar");
  return { context, page };
}
const settle = (page) => page.waitForLoadState("networkidle").then(() => page.waitForTimeout(400));

// ------------------------------------------------------------------ desktop
{
  const { context, page } = await session({ width: 1440, height: 900 });
  await page.goto(`${BASE}/#/c/${CID}`);
  await page.waitForSelector(".msg");
  await settle(page);
  await shot(page, "desktop-conversation");
  if (process.env.SPARSE) {
    await page.goto(`${BASE}/#/c/${process.env.SPARSE}`);
    await page.waitForSelector(".msg");
    await settle(page);
    await shot(page, "desktop-sparse");
    await page.goto(`${BASE}/#/c/${CID}`);
    await page.waitForSelector(".msg");
    await settle(page);
  }
  await page.locator(".stream").evaluate((el) => (el.scrollTop = el.scrollHeight / 3));
  await page.waitForTimeout(300);
  await shot(page, "desktop-conversation-middle");

  // composer: one upload in progress, one failed
  let held = 0;
  await page.route("**/api/upload-sessions/*/chunks/**", async (route) => {
    if (route.request().url().includes("/chunks/0")) return route.continue();
    held++;
    await new Promise(() => {}); // never answered: the upload stays in progress
  });
  const big = Buffer.alloc(20 * 1024 * 1024, 7);
  await page.locator('input[type="file"]').setInputFiles([{ name: "现场录音-2026-11-03-电话会（王经理、李律师）.m4a", mimeType: "audio/mp4", buffer: big }]);
  await page.waitForFunction(() => /上传中 [1-9]\d*%/.test(document.querySelector(".pending")?.textContent ?? ""), null, { timeout: 20000 }).catch(() => {});
  await page.waitForTimeout(600);
  await shot(page, "desktop-composer-uploading");
  await page.unroute("**/api/upload-sessions/*/chunks/**");
  for (const b of await page.locator(".pending button", { hasText: /取消|移除/ }).all()) await b.click().catch(() => {});

  // message menu
  const lastMsg = page.locator(".msg.outgoing").last();
  await lastMsg.hover();
  await lastMsg.locator('[aria-haspopup="menu"]').click();
  await page.waitForTimeout(200);
  await shot(page, "desktop-message-menu");
  await page.keyboard.press("Escape");

  // a confirmation dialog (cancelled)
  await page.goto(`${BASE}/#/c/${CID}`);
  await page.waitForSelector(".msg");
  const more = page.locator(".conv-header").getByRole("button", { name: "会话操作" });
  if (await more.count()) {
    await more.click();
    await page.getByRole("menuitem", { name: "删除会话" }).click();
    await page.locator(".dialog").waitFor();
    await page.waitForTimeout(200);
    await shot(page, "desktop-dialog");
    await page.keyboard.press("Escape");
  }

  // file drawer
  await page.goto(`${BASE}/#/c/${CID}`);
  await page.waitForSelector(".msg");
  await page.getByRole("button", { name: /^文件/ }).first().click();
  await page.waitForSelector(".file-row");
  await settle(page);
  await shot(page, "desktop-files");

  // agent panel
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: /智能体/ }).first().click().catch(async () => {
    await page.getByRole("button", { name: /更多/ }).first().click();
    await page.getByRole("menuitem", { name: /智能体/ }).click();
  });
  await page.waitForSelector(".side-panel");
  await settle(page);
  await shot(page, "desktop-agent");

  // search
  await page.goto(`${BASE}/#/search?q=${encodeURIComponent("违约金")}`);
  await page.waitForSelector(".result");
  await settle(page);
  await shot(page, "desktop-search");
  await page.goto(`${BASE}/#/search?q=${encodeURIComponent("付款周期")}&types=content`);
  await page.waitForSelector(".result, .search-results .muted");
  await settle(page);
  await shot(page, "desktop-search-content");

  // load error
  await page.route("**/api/conversations/*/messages?limit=*", (r) => r.fulfill({ status: 503, body: '{"detail":"服务暂时不可用"}', contentType: "application/json" }));
  await page.goto(`${BASE}/#/`);
  await page.goto(`${BASE}/#/c/${CID}`);
  await page.waitForTimeout(1200);
  await shot(page, "desktop-load-error");
  await page.unroute("**/api/conversations/*/messages?limit=*");

  // empty state + settings
  await page.goto(`${BASE}/#/`);
  await settle(page);
  await shot(page, "desktop-empty");
  await page.goto(`${BASE}/#/settings/tokens`);
  await settle(page);
  await shot(page, "desktop-settings");
  await context.close();
}

// ------------------------------------------------------------------ phone
{
  const { context, page } = await session({ width: 390, height: 844 }, { deviceScaleFactor: 2, isMobile: true, hasTouch: true });
  await settle(page);
  await shot(page, "phone-list");
  await page.goto(`${BASE}/#/c/${CID}`);
  await page.waitForSelector(".msg");
  await settle(page);
  await shot(page, "phone-conversation");
  if (process.env.SPARSE) {
    await page.goto(`${BASE}/#/c/${process.env.SPARSE}`);
    await page.waitForSelector(".msg");
    await settle(page);
    await shot(page, "phone-sparse");
    await page.goto(`${BASE}/#/c/${CID}`);
    await page.waitForSelector(".msg");
  }
  await page.getByRole("button", { name: /^文件/ }).first().click().catch(async () => {
    await page.getByRole("button", { name: /更多/ }).first().click();
    await page.getByRole("menuitem", { name: /文件/ }).click();
  });
  await page.waitForSelector(".file-row");
  await settle(page);
  await shot(page, "phone-files");
  await page.goto(`${BASE}/#/search?q=${encodeURIComponent("违约金")}`);
  await page.waitForSelector(".result");
  await settle(page);
  await shot(page, "phone-search");
  await context.close();
}

// ------------------------------------------------------------------ login
{
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: "zh-CN" });
  const page = await context.newPage();
  await page.goto(BASE);
  await page.waitForSelector("form");
  await shot(page, "desktop-login");
  await context.close();
}
await browser.close();
console.log("shots done");
