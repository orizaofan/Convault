// Screens in English and Chinese for review (no assertions beyond loading without page errors).
import { chromium } from "playwright";
const BASE = process.env.BASE_URL, PASSWORD = process.env.ADMIN_PASSWORD, SHOTS = process.env.SHOTS_DIR;
const browser = await chromium.launch();
const errors = [];
for (const [loc, w, h] of [["en-US", 1360, 900], ["en-US", 390, 844], ["zh-CN", 1360, 900]]) {
  const ctx = await browser.newContext({ viewport: { width: w, height: h }, locale: loc, isMobile: w < 500, hasTouch: w < 500 });
  const page = await ctx.newPage();
  page.on("pageerror", (e) => errors.push(`${loc} ${w}: ${e.message}`));
  await page.goto(BASE);
  await page.screenshot({ path: `${SHOTS}/i18n-${loc}-${w}-login.png` });
  await page.locator("input[type=password]").fill(PASSWORD);
  await page.locator("form button.primary").click();
  await page.locator(".sidebar").waitFor();
  for (const [name, hash] of [["home", "#/"], ["tokens", "#/settings/tokens"], ["steward", "#/settings/steward"], ["search", "#/search?q=a"]]) {
    await page.goto(`${BASE}/${hash}`);
    await page.waitForTimeout(900);
    await page.screenshot({ path: `${SHOTS}/i18n-${loc}-${w}-${name}.png` });
  }
  await ctx.close();
}
console.log(errors.length ? errors.join("\n") : "no page errors");
await browser.close();
