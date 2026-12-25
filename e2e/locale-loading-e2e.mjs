// The English texts are a separate chunk: Chinese readers never download it, English ones get it before the
// first render, and a failed download leaves the interface usable and is retried on the next page load.
import assert from "node:assert/strict";
import { chromium, webkit } from "playwright";

const base = process.env.BASE_URL || "http://127.0.0.1:5173";
const isEnglish = (url) => /\/assets\/en-[^/]+\.js$/.test(new URL(url).pathname);

for (const engine of [chromium, webkit]) {
  const browser = await engine.launch();
  try {
    const open = async (locale) => {
      const page = await (await browser.newContext({ locale, serviceWorkers: "block" })).newPage();
      const english = [];
      page.on("request", (r) => isEnglish(r.url()) && english.push(r.url()));
      await page.route("**/api/**", (r) => r.fulfill({ status: 401, json: {} }));
      return { page, english };
    };
    const zhLogin = (page) => page.getByRole("button", { name: "登录", exact: true });
    const enLogin = (page) => page.getByRole("button", { name: "Sign in", exact: true });
    const pick = (page, l) => page.locator(".lang-switch select").selectOption(l);

    const zh = await open("zh-CN");
    await zh.page.goto(base);
    await zhLogin(zh.page).waitFor();
    assert.equal(zh.english.length, 0, "a Chinese interface must not download the English texts");

    // The first attempt fails: nothing changes, and the choice applies after a reload.
    let block = true;
    await zh.page.route(isEnglishUrl, (r) => (block ? r.abort() : r.continue()));
    const refused = zh.page.waitForEvent("console", (m) => m.text().includes("could not load"));
    await pick(zh.page, "en");
    await refused;
    assert.ok(await zhLogin(zh.page).isVisible(), "a failed download keeps the current language");
    assert.equal(await zh.page.evaluate(() => document.documentElement.lang), "zh-CN");
    await zh.page.reload();
    await zhLogin(zh.page).waitFor();
    assert.equal(await zh.page.locator(".lang-switch select").inputValue(), "zh");
    assert.equal(await zh.page.evaluate(() => localStorage.getItem("cv_lang")), "en");
    block = false;
    await zh.page.reload();
    await enLogin(zh.page).waitFor();

    const direct = await open("zh-CN");
    await direct.page.goto(base);
    await direct.page.evaluate(() => (window.__sameDocument = true));
    await pick(direct.page, "en");
    await enLogin(direct.page).waitFor();
    assert.equal(await direct.page.evaluate(() => window.__sameDocument), true, "switching must not reload the page");

    const en = await open("en-US");
    await en.page.goto(base);
    await enLogin(en.page).waitFor();
    assert.equal(en.english.length, 1);
    assert.equal(await en.page.evaluate(() => document.documentElement.lang), "en");
    await pick(en.page, "zh");
    await zhLogin(en.page).waitFor();
    await pick(en.page, "en");
    await enLogin(en.page).waitFor();

    const broken = await open("en-US");
    await broken.page.route(isEnglishUrl, (r) => r.abort());
    await broken.page.goto(base);
    await zhLogin(broken.page).waitFor();
    assert.equal(await broken.page.evaluate(() => document.documentElement.lang), "zh-CN");
    assert.equal(await broken.page.locator(".lang-switch select").inputValue(), "zh");
    assert.equal(await broken.page.evaluate(() => localStorage.getItem("cv_lang")), null);
    await broken.page.unroute(isEnglishUrl);
    await broken.page.reload();
    await enLogin(broken.page).waitFor();
    assert.equal(await broken.page.locator(".lang-switch select").inputValue(), "en");
    console.log(`PASS ${engine.name()}: English texts load only when needed`);
  } finally {
    await browser.close();
  }
}

function isEnglishUrl(url) {
  return isEnglish(url.href);
}
